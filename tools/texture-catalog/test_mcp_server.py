import io
import json
import os
import sys
import tempfile
import unittest
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import mcp_server as m

CATALOG = {
    "a.jpg": {"filename": "a.jpg", "description": "Green camo fabric", "category": "pattern", "tags": ["green", "camo"],
              "material": "fabric", "map_type": "albedo", "tileable": "yes", "colors": ["olive"],
              "normalMap": {"runId": "r1", "normalUrl": "/n/a.png", "generatedAt": "t"}, "normalMapRuns": ["r1"]},
    "sub/b.png": {"filename": "b.png", "description": "Rusty metal plate", "category": "metal", "tags": ["rust", "Green"],
                  "material": "metal", "map_type": "albedo", "tileable": "no", "colors": []},
}

def rpc(folder, *msgs):
    out = io.StringIO()
    inp = io.StringIO("".join(json.dumps(x) + "\n" for x in msgs))
    m.serve(folder, stdin=inp, stdout=out)
    return [json.loads(l) for l in out.getvalue().splitlines()]

class T(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp()
        with open(os.path.join(self.dir, "catalog.json"), "w", encoding="utf-8") as h:
            json.dump(CATALOG, h)
        open(os.path.join(self.dir, "a.jpg"), "wb").close()

    def call(self, name, args):
        r = rpc(self.dir, {"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": name, "arguments": args}})[0]
        return r["result"]

    def test_handshake_and_list(self):
        r = rpc(self.dir, {"jsonrpc": "2.0", "id": 0, "method": "initialize", "params": {"protocolVersion": "2025-06-18"}},
                {"jsonrpc": "2.0", "method": "notifications/initialized"},
                {"jsonrpc": "2.0", "id": 2, "method": "tools/list"})
        self.assertEqual(len(r), 2)
        self.assertEqual(r[0]["result"]["protocolVersion"], "2025-06-18")
        self.assertEqual({t["name"] for t in r[1]["result"]["tools"]}, {"list_categories", "list_tags", "search_textures", "get_texture"})

    def test_search_filters(self):
        res = json.loads(self.call("search_textures", {"query": "green"})["content"][0]["text"])
        self.assertEqual([x["path"] for x in res["results"]], ["a.jpg", "sub/b.png"])
        res = json.loads(self.call("search_textures", {"tags": ["rust"]})["content"][0]["text"])
        self.assertEqual(res["total"], 1)
        res = json.loads(self.call("search_textures", {"has_normal_map": True})["content"][0]["text"])
        self.assertEqual(res["results"][0]["path"], "a.jpg")

    def test_match_any_ranks_fullest_first(self):
        res = json.loads(self.call("search_textures", {"query": "green metal rust", "match_mode": "any"})["content"][0]["text"])
        self.assertEqual(res["match_mode"], "any")
        self.assertEqual(res["results"][0]["path"], "sub/b.png")
        self.assertEqual(sorted(res["results"][0]["matched_words"]), ["green", "metal", "rust"])
        self.assertEqual(res["results"][1]["matched_words"], ["green"])

    def test_match_all_is_default_and_reports_words(self):
        res = json.loads(self.call("search_textures", {"query": "green metal"})["content"][0]["text"])
        self.assertEqual(res["total"], 1)
        self.assertEqual(res["results"][0]["matched_words"], ["green", "metal"])
        self.assertTrue(self.call("search_textures", {"query": "x", "match_mode": "maybe"})["isError"])

    def test_categories_tags(self):
        cats = json.loads(self.call("list_categories", {})["content"][0]["text"])
        self.assertEqual(len(cats), 2)
        tags = json.loads(self.call("list_tags", {})["content"][0]["text"])
        self.assertEqual(tags[0], {"tag": "green", "count": 2})

    def test_get_texture_and_errors(self):
        res = json.loads(self.call("get_texture", {"path": "a.jpg"})["content"][0]["text"])
        self.assertTrue(res["file_exists"])
        self.assertEqual(res["normal_map"]["url"], "/n/a.png")
        self.assertTrue(self.call("get_texture", {"path": "nope.jpg"})["isError"])
        self.assertTrue(self.call("get_texture", {"path": "../../etc/passwd"})["isError"])
        self.assertTrue(self.call("search_textures", {"limit": "x"})["isError"])

    def test_unknown_method_and_readonly(self):
        r = rpc(self.dir, {"jsonrpc": "2.0", "id": 9, "method": "resources/list"})[0]
        self.assertEqual(r["error"]["code"], -32601)
        with open(os.path.join(self.dir, "catalog.json"), "rb") as h: before = h.read()
        self.call("search_textures", {})
        with open(os.path.join(self.dir, "catalog.json"), "rb") as h: self.assertEqual(before, h.read())

if __name__ == "__main__":
    unittest.main()
