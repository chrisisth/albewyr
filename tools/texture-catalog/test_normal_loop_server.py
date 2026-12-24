"""Unit tests for the local normal-map helper's request safety primitives."""
from __future__ import annotations

import base64
import io
import math
import tempfile
import threading
import unittest
from pathlib import Path
from urllib.error import HTTPError
from urllib.request import Request, urlopen
from unittest.mock import patch

from PIL import Image, ImageDraw

import normal_loop_server as helper


class ParameterValidationTests(unittest.TestCase):
    def test_defaults_are_documented_and_supported(self) -> None:
        values, warnings = helper.validate_parameters({})
        self.assertEqual(values, helper.DEFAULT_PARAMETERS)
        self.assertEqual(warnings, [])

    def test_clamps_numeric_values_and_ignores_unknown_parameters(self) -> None:
        values, warnings = helper.validate_parameters({"contrast": 8, "detail": -4, "bad": 2})
        self.assertEqual(values["contrast"], helper.PARAMETER_LIMITS["contrast"][1])
        self.assertEqual(values["detail"], helper.PARAMETER_LIMITS["detail"][0])
        self.assertNotIn("bad", values)
        self.assertEqual(len(warnings), 3)

    def test_invalid_values_retain_previous_valid_values(self) -> None:
        previous = {**helper.DEFAULT_PARAMETERS, "contrast": 1.4, "overlap": "LARGE"}
        values, warnings = helper.validate_parameters(
            {"contrast": float("nan"), "normal_strength": True, "overlap": "invalid"}, previous
        )
        self.assertEqual(values["contrast"], 1.4)
        self.assertEqual(values["normal_strength"], helper.DEFAULT_PARAMETERS["normal_strength"])
        self.assertEqual(values["overlap"], "LARGE")
        self.assertEqual(len(warnings), 3)

    def test_non_object_suggestions_fall_back_safely(self) -> None:
        previous = {**helper.DEFAULT_PARAMETERS, "brightness": 1.2}
        values, warnings = helper.validate_parameters(["bad"], previous)
        self.assertEqual(values, previous)
        self.assertTrue(warnings)


class RequestSafetyTests(unittest.TestCase):
    def test_run_ids_are_contained_and_traversal_is_rejected(self) -> None:
        with tempfile.TemporaryDirectory() as temporary_dir:
            root = Path(temporary_dir) / "outputs"
            textures = Path(temporary_dir) / "textures"
            valid_id = "01234567-89ab-cdef-0123-456789abcdef"
            self.assertEqual(
                helper.safe_run_directory(valid_id, root, textures),
                root.resolve() / valid_id,
            )
            with self.assertRaises(helper.RequestError):
                helper.safe_run_directory("../../textures", root, textures)
            with self.assertRaises(helper.RequestError):
                helper.safe_run_directory(valid_id, textures / "generated", textures)

    def test_upload_decodes_data_urls_and_rejects_bad_base64(self) -> None:
        payload = b"image bytes"
        data_url = "data:image/png;base64," + base64.b64encode(payload).decode("ascii")
        self.assertEqual(helper.decode_upload(data_url, "imageBase64"), payload)
        with self.assertRaises(helper.RequestError):
            helper.decode_upload("not-base64!", "imageBase64")

    def test_reference_is_ephemeral_and_never_written_to_output(self) -> None:
        with tempfile.TemporaryDirectory() as temporary_dir:
            output = Path(temporary_dir) / "run-output"
            output.mkdir()
            reference = b"reference image"
            with helper.temporary_uploads(b"albedo", reference) as (albedo_path, reference_path):
                self.assertIsNotNone(reference_path)
                assert reference_path is not None
                self.assertEqual(albedo_path.read_bytes(), b"albedo")
                self.assertEqual(reference_path.read_bytes(), reference)
                self.assertFalse(reference_path.is_relative_to(output))
                temporary_reference_path = reference_path
            self.assertFalse(temporary_reference_path.exists())
            self.assertEqual(list(output.iterdir()), [])

    def test_missing_deepbump_paths_are_reported_actionably(self) -> None:
        with tempfile.TemporaryDirectory() as temporary_dir:
            missing = Path(temporary_dir) / "missing"
            status = helper.runtime_status(missing / "cli.py", missing / "python.exe")
            self.assertFalse(status["available"])
            self.assertEqual(status["missing"], [str(missing / "cli.py"), str(missing / "python.exe")])
            self.assertIn("prerequisites are missing", str(status["message"]))

    def test_manifest_is_saved_without_touching_round_metadata_and_rejects_reference_bytes(self) -> None:
        with tempfile.TemporaryDirectory() as temporary_dir:
            output_root = Path(temporary_dir) / "outputs"
            run_id = "01234567-89ab-cdef-0123-456789abcdef"
            round_dir = output_root / run_id / "round-01"
            round_dir.mkdir(parents=True)
            (round_dir / "round.json").write_text(
                '{"roundNumber":1,"parameters":{"overlap":"MEDIUM"}}\n', encoding="utf-8"
            )
            manifest = {
                "runId": run_id,
                "referenceComparisonProvided": True,
                "rounds": [{
                    "roundNumber": 1,
                    "status": "Ready",
                }],
                "winner": {"roundNumber": 1, "parameters": {"overlap": "MEDIUM"}},
            }
            with patch.object(helper, "OUTPUT_ROOT", output_root):
                result = helper.save_run_manifest(run_id, manifest)
                round_metadata = helper.json.loads((round_dir / "round.json").read_text(encoding="utf-8"))
                saved_manifest = helper.json.loads((output_root / run_id / "run-manifest.json").read_text(encoding="utf-8"))
                with self.assertRaises(helper.RequestError):
                    helper.save_run_manifest(run_id, {"referenceBase64": "not saved"})

            self.assertEqual(result["manifestUrl"], f"/normal-loop-output/{run_id}/run-manifest.json")
            self.assertEqual(round_metadata, {"roundNumber": 1, "parameters": {"overlap": "MEDIUM"}})
            self.assertEqual(saved_manifest["winner"]["roundNumber"], 1)
            self.assertTrue(saved_manifest["referenceComparisonProvided"])
            self.assertFalse((output_root / run_id / "reference.jpg").exists())


class HttpRouteTests(unittest.TestCase):
    def test_health_static_manifest_and_cancel_routes(self) -> None:
        with tempfile.TemporaryDirectory() as temporary_dir:
            output_root = Path(temporary_dir) / "outputs"
            run_id = "01234567-89ab-cdef-0123-456789abcdef"
            run_dir = output_root / run_id
            run_dir.mkdir(parents=True)
            server = helper.ThreadingHTTPServer(("127.0.0.1", 0), helper.NormalLoopHandler)
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            base_url = f"http://127.0.0.1:{server.server_port}"
            try:
                with urlopen(base_url + "/api/health", timeout=5) as response:
                    self.assertEqual(response.status, 200)
                    self.assertIn("available", helper.json.loads(response.read()))
                with urlopen(base_url + "/normal-loop.html", timeout=5) as response:
                    self.assertEqual(response.status, 200)
                    self.assertIn(b"Normal Map Tuning", response.read())
                preflight_request = Request(
                    base_url + "/api/health",
                    headers={"Origin": "http://localhost:8000"},
                    method="OPTIONS",
                )
                with urlopen(preflight_request, timeout=5) as response:
                    self.assertEqual(response.status, 204)
                    self.assertEqual(response.headers.get("Access-Control-Allow-Origin"), "http://localhost:8000")

                invalid_request = Request(
                    base_url + "/api/generate",
                    data=b'{"roundNumber":1}',
                    headers={"Content-Type": "application/json"},
                    method="POST",
                )
                with self.assertRaises(HTTPError) as invalid_response:
                    urlopen(invalid_request, timeout=5)
                self.assertEqual(invalid_response.exception.code, 400)

                manifest_body = helper.json.dumps({
                    "runId": run_id,
                    "manifest": {"runId": run_id, "rounds": [], "referenceComparisonProvided": False},
                }).encode("utf-8")
                manifest_request = Request(
                    base_url + "/api/manifest",
                    data=manifest_body,
                    headers={"Content-Type": "application/json"},
                    method="POST",
                )
                with patch.object(helper, "OUTPUT_ROOT", output_root):
                    with urlopen(manifest_request, timeout=5) as response:
                        self.assertEqual(response.status, 200)
                        self.assertTrue((run_dir / "run-manifest.json").is_file())

                    job_id = "11234567-89ab-cdef-0123-456789abcdef"
                    with helper.registered_job(job_id) as job:
                        cancel_request = Request(
                            base_url + "/api/cancel",
                            data=helper.json.dumps({"jobId": job_id}).encode("utf-8"),
                            headers={"Content-Type": "application/json"},
                            method="POST",
                        )
                        with urlopen(cancel_request, timeout=5) as response:
                            self.assertTrue(helper.json.loads(response.read())["cancelled"])
                        self.assertTrue(job["cancel"].is_set())
            finally:
                server.shutdown()
                server.server_close()
                thread.join(timeout=5)


class PreviewRenderingTests(unittest.TestCase):
    @staticmethod
    def normal_gradient(width: int = 64, height: int = 32) -> Image.Image:
        pixels = []
        for y in range(height):
            ny = -0.25 + 0.5 * y / max(1, height - 1)
            for x in range(width):
                nx = -0.75 + 1.5 * x / max(1, width - 1)
                nz = math.sqrt(max(0.0, 1.0 - nx * nx - ny * ny))
                pixels.append(tuple(round((component + 1.0) * 127.5) for component in (nx, ny, nz)))
        normal = Image.new("RGB", (width, height))
        normal.putdata(pixels)
        return normal

    def test_previews_are_grayscale_and_independent_of_albedo_color(self) -> None:
        normal = self.normal_gradient()
        red_source = Image.new("RGB", (1600, 800), (255, 0, 0))
        blue_source = Image.new("RGB", (1600, 800), (0, 0, 255))
        direction = (0.78, -0.52, 0.35)

        red_preview = helper.lit_preview(red_source, normal, direction)
        blue_preview = helper.lit_preview(blue_source, normal, direction)

        self.assertEqual(red_preview.tobytes(), blue_preview.tobytes())
        red_channel = red_preview.getchannel("R").tobytes()
        self.assertEqual(red_channel, red_preview.getchannel("G").tobytes())
        self.assertEqual(red_channel, red_preview.getchannel("B").tobytes())
        self.assertGreater(len(set(red_channel)), 1)

    def test_both_fixed_grazing_directions_show_normal_variation(self) -> None:
        source = Image.new("RGB", (64, 32), (120, 110, 100))
        normal = self.normal_gradient()

        previews = [helper.lit_preview(source, normal, direction) for direction in helper.PREVIEW_LIGHT_DIRECTIONS]

        for preview in previews:
            red_channel = preview.getchannel("R").tobytes()
            self.assertGreater(len(set(red_channel)), 1)
            self.assertEqual(red_channel, preview.getchannel("G").tobytes())
            self.assertEqual(red_channel, preview.getchannel("B").tobytes())
        self.assertNotEqual(previews[0].tobytes(), previews[1].tobytes())
        self.assertTrue(all(direction[2] < 0.78 for direction in helper.PREVIEW_LIGHT_DIRECTIONS))

    def test_preview_size_is_source_proportional_and_capped_without_mutating_normal(self) -> None:
        normal = self.normal_gradient()
        normal_bytes = normal.tobytes()
        reference = Image.new("RGB", normal.size, (128, 128, 255))
        distance_before = helper.normal_distance_degrees(normal, reference)

        with patch.object(helper, "MAX_PREVIEW_SIZE", 1024):
            large_preview = helper.lit_preview(
                Image.new("RGB", (1600, 800), (90, 90, 90)),
                normal,
                helper.PREVIEW_LIGHT_DIRECTIONS[0],
            )
        small_preview = helper.lit_preview(
            Image.new("RGB", (400, 200), (90, 90, 90)),
            normal,
            helper.PREVIEW_LIGHT_DIRECTIONS[0],
        )

        self.assertEqual(large_preview.size, (1024, 512))
        self.assertEqual(small_preview.size, (400, 200))
        self.assertEqual(normal.tobytes(), normal_bytes)
        self.assertEqual(helper.normal_distance_degrees(normal, reference), distance_before)


def fake_deepbump(source: Path, destination: Path, overlap: str, job: dict) -> str:
    with Image.open(source) as image:
        image.convert("RGB").save(destination, format="PNG")
    return ""


def fake_deepbump_height(normal: Path, destination: Path, job: dict) -> str:
    with Image.open(normal) as image:
        Image.new("RGB", image.size, (128, 128, 128)).save(destination, format="PNG")
    return ""


class SaveTests(unittest.TestCase):
    RUN_ID = "01234567-89ab-cdef-0123-456789abcdef"

    def test_saved_result_is_the_kept_full_resolution_candidate_and_can_be_replaced(self) -> None:
        buffer = io.BytesIO()
        Image.effect_noise((1200, 900), 60).convert("RGB").save(buffer, format="PNG")
        image = base64.b64encode(buffer.getvalue()).decode("ascii")
        with tempfile.TemporaryDirectory() as temporary_dir:
            output_root = Path(temporary_dir) / "outputs"
            run_dir = output_root / self.RUN_ID
            with patch.object(helper, "OUTPUT_ROOT", output_root), patch.object(helper, "run_deepbump", fake_deepbump), patch.object(helper, "run_deepbump_height", fake_deepbump_height):
                for number, preset in ((1, "Default"), (12, "Earth")):
                    helper.generate_round(
                        {"runId": self.RUN_ID, "roundNumber": number, "filename": "large.png", "imageBase64": image,
                         "parameters": helper.BUILT_IN_PRESETS[preset]},
                        {"cancel": threading.Event(), "process": None},
                    )
                    result = helper.save_winner(self.RUN_ID, number)
                    self.assertEqual(result["parameters"], helper.BUILT_IN_PRESETS[preset])
                    self.assertEqual(
                        (run_dir / "final" / "normal.png").read_bytes(),
                        (run_dir / f"round-{number:02d}" / "normal.png").read_bytes(),
                    )
                with self.assertRaises(helper.RequestError):
                    helper.save_winner(self.RUN_ID, 2)
            with Image.open(run_dir / "final" / "normal.png") as final:
                self.assertEqual(final.size, (1200, 900))
            winner = helper.json.loads((run_dir / "final" / "winner.json").read_text(encoding="utf-8"))
            self.assertEqual(winner["roundNumber"], 12)

    def test_presets_saved_in_the_file_stay_listed(self) -> None:
        with tempfile.TemporaryDirectory() as temporary_dir:
            presets_file = Path(temporary_dir) / "normal-presets.json"
            parameters = {**helper.DEFAULT_PARAMETERS, "detail": 0.8}
            with patch.object(helper, "PRESETS_FILE", presets_file):
                self.assertEqual(len(helper.settings_options()["presets"]), 6)
                presets_file.write_text(helper.json.dumps({"presets": [{"name": "Moss", "parameters": parameters}]}), encoding="utf-8")
                self.assertEqual(helper.settings_options()["presets"][-1], {"name": "Moss", "parameters": parameters})

    def test_map_only_keeps_the_maps_without_previews(self) -> None:
        buffer = io.BytesIO()
        Image.new("RGB", (64, 48), (90, 110, 125)).save(buffer, format="PNG")
        payload = {"runId": self.RUN_ID, "roundNumber": 1, "filename": "a.png", "mapOnly": True,
                   "imageBase64": base64.b64encode(buffer.getvalue()).decode("ascii")}
        with tempfile.TemporaryDirectory() as temporary_dir:
            output_root = Path(temporary_dir)
            with patch.object(helper, "OUTPUT_ROOT", output_root), patch.object(helper, "run_deepbump", fake_deepbump), patch.object(helper, "run_deepbump_height", fake_deepbump_height):
                result = helper.generate_round(payload, {"cancel": threading.Event(), "process": None})
            names = sorted(path.name for path in (output_root / self.RUN_ID / "round-01").iterdir())
            self.assertEqual(names, ["ao.png", "height.png", "normal.png", "round.json"])
            self.assertNotIn("previewLightAUrl", result)

    def test_delete_runs_removes_catalog_runs_and_keeps_tuning_runs(self) -> None:
        tuned = "11111111-1111-1111-1111-111111111111"
        with tempfile.TemporaryDirectory() as temporary_dir:
            output_root = Path(temporary_dir)
            (output_root / self.RUN_ID / "round-01").mkdir(parents=True)
            (output_root / tuned / "final").mkdir(parents=True)
            with patch.object(helper, "OUTPUT_ROOT", output_root):
                result = helper.delete_runs([self.RUN_ID, tuned, "22222222-2222-2222-2222-222222222222"])
                with self.assertRaises(helper.RequestError):
                    helper.delete_runs(["../elsewhere"])
            self.assertEqual(result, {"deleted": [self.RUN_ID], "kept": [tuned]})
            self.assertEqual([path.name for path in output_root.iterdir()], [tuned])

    def test_built_in_presets_are_valid(self) -> None:
        for parameters in helper.BUILT_IN_PRESETS.values():
            self.assertEqual(helper.validate_parameters(parameters), (parameters, []))


class DeepBumpSmokeTests(unittest.TestCase):
    @unittest.skipUnless(helper.runtime_status()["available"], "DeepBump runtime is unavailable")
    def test_round_writes_normals_previews_and_only_numeric_reference_data(self) -> None:
        albedo = Image.new("RGB", (256, 256), (90, 110, 125))
        ImageDraw.Draw(albedo).line((0, 0, 255, 255), fill=(210, 180, 130), width=12)
        albedo_buffer = io.BytesIO()
        albedo.save(albedo_buffer, format="PNG")
        reference = Image.new("RGB", (256, 256), (128, 128, 255))
        reference_buffer = io.BytesIO()
        reference.save(reference_buffer, format="PNG")

        with tempfile.TemporaryDirectory() as temporary_dir:
            output_root = Path(temporary_dir) / "outputs"
            run_id = "01234567-89ab-cdef-0123-456789abcdef"
            with patch.object(helper, "OUTPUT_ROOT", output_root):
                result = helper.generate_round(
                    {
                        "runId": run_id,
                        "roundNumber": 1,
                        "filename": "smoke.png",
                        "imageBase64": base64.b64encode(albedo_buffer.getvalue()).decode("ascii"),
                        "referenceBase64": base64.b64encode(reference_buffer.getvalue()).decode("ascii"),
                        "parameters": helper.DEFAULT_PARAMETERS,
                    },
                    {"cancel": threading.Event(), "process": None},
                )
                final = helper.save_winner(run_id, 1)

            round_dir = output_root / run_id / "round-01"
            final_dir = output_root / run_id / "final"
            self.assertTrue((round_dir / "normal.png").is_file())
            self.assertTrue((round_dir / "preview-light-a.png").is_file())
            self.assertTrue((round_dir / "preview-light-b.png").is_file())
            with Image.open(round_dir / "normal.png") as normal:
                self.assertEqual(normal.size, (256, 256))
            self.assertIsInstance(result["referenceMeanAngularDistanceDegrees"], float)
            self.assertFalse(any("reference" in path.name.casefold() for path in round_dir.iterdir()))
            self.assertTrue((final_dir / "normal.png").is_file())
            self.assertTrue(final["normalUrl"].endswith("/final/normal.png"))
            with Image.open(final_dir / "normal.png") as normal:
                self.assertEqual(normal.size, (256, 256))


class StoreMapsTests(unittest.TestCase):
    def _png(self, size: tuple[int, int], color: tuple[int, int, int]) -> str:
        buffer = io.BytesIO()
        Image.new("RGB", size, color).save(buffer, format="PNG")
        return base64.b64encode(buffer.getvalue()).decode()

    def _payload(self, run_id: str, **overrides: object) -> dict[str, object]:
        payload: dict[str, object] = {
            "runId": run_id,
            "filename": "Rock Trail.png",
            "parameters": {},
            "normal": self._png((8, 6), (128, 128, 255)),
            "height": self._png((8, 6), (90, 90, 90)),
            "ao": self._png((8, 6), (255, 255, 255)),
        }
        payload.update(overrides)
        return payload

    def test_stores_three_maps_as_one_round_and_refuses_a_second_write(self) -> None:
        run_id = "3f1c2a64-6f0e-4d8a-9a52-0b7c1e2d4f10"
        with tempfile.TemporaryDirectory() as temporary_dir:
            root = Path(temporary_dir) / "normal-loop-output"
            stored = helper.store_maps(self._payload(run_id), root)
            self.assertEqual(stored["normalUrl"], f"/normal-loop-output/{run_id}/round-01/normal.png")
            round_dir = root / run_id / "round-01"
            for name in ("normal.png", "height.png", "ao.png", "round.json"):
                self.assertTrue((round_dir / name).is_file(), name)
            self.assertEqual(sorted(path.name for path in (root / run_id).iterdir()), ["round-01"])
            with self.assertRaises(helper.RequestError):
                helper.store_maps(self._payload(run_id), root)

    def test_rejects_bad_maps_without_leaving_a_run(self) -> None:
        run_id = "7a9d0c11-2b3e-4f5a-8b6c-1d2e3f4a5b6c"
        jpeg = io.BytesIO()
        Image.new("RGB", (8, 6), (1, 2, 3)).save(jpeg, format="JPEG")
        cases = (
            self._payload(run_id, height=base64.b64encode(jpeg.getvalue()).decode()),
            self._payload(run_id, ao=self._png((4, 4), (255, 255, 255))),
            self._payload(run_id, normal="not base64!"),
        )
        with tempfile.TemporaryDirectory() as temporary_dir:
            root = Path(temporary_dir) / "normal-loop-output"
            for payload in cases:
                with self.assertRaises(helper.RequestError):
                    helper.store_maps(payload, root)
            self.assertFalse((root / run_id).exists())


if __name__ == "__main__":
    unittest.main()

class AmbientOcclusionTests(unittest.TestCase):
    def test_flat_height_is_unoccluded_and_a_narrow_groove_is_darker_than_the_surface(self):
        flat = Image.new("L", (64, 64), 128)
        flat_ao = helper.compute_ao(flat)
        self.assertEqual(flat_ao.getextrema(), (255, 255))

        groove = Image.new("L", (64, 64), 255)
        ImageDraw.Draw(groove).line((32, 0, 32, 63), fill=0, width=4)
        groove_ao = helper.compute_ao(groove)
        self.assertLess(groove_ao.getpixel((31, 32)), groove_ao.getpixel((2, 2)))


class ExportHistoryTests(unittest.TestCase):
    def test_save_list_and_delete_stay_inside_the_export_folder(self) -> None:
        with tempfile.TemporaryDirectory() as temporary_dir:
            root = Path(temporary_dir) / "exports"
            zip_bytes = b"PK\x03\x04" + b"0" * 32
            saved = helper.save_export({"name": "Rock Trail/godot.zip", "zipBase64": base64.b64encode(zip_bytes).decode()}, root)
            self.assertTrue(saved["id"].endswith("_Rock_Trail_godot.zip"))
            listed = helper.list_exports(root)["exports"]
            self.assertEqual([entry["id"] for entry in listed], [saved["id"]])
            self.assertEqual((root / saved["id"]).read_bytes(), zip_bytes)
            self.assertEqual(helper.delete_export(saved["id"], root), {"id": saved["id"], "deleted": True})
            self.assertEqual(helper.list_exports(root)["exports"], [])

    def test_rejects_non_zip_data_and_path_traversal(self) -> None:
        with tempfile.TemporaryDirectory() as temporary_dir:
            root = Path(temporary_dir) / "exports"
            with self.assertRaises(helper.RequestError):
                helper.save_export({"name": "x.zip", "zipBase64": base64.b64encode(b"not a zip").decode()}, root)
            for bad_id in ("../secret.zip", "20261223-203700-abc123_../../x.zip", "x.zip", None):
                with self.assertRaises(helper.RequestError):
                    helper.delete_export(bad_id, root)
