import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const llmSource = await readFile(new URL("./llm.js", import.meta.url), "utf8");
const llmModuleUrl = `data:text/javascript;base64,${Buffer.from(llmSource).toString("base64")}`;
const { createAnalysisParser, createAnalysisSchema, singleWordCategory } = await import(llmModuleUrl);

const mapTypes = ["albedo", "normal", "unknown"];
const tileableValues = ["yes", "no", "unknown"];
const parseAnalysisContent = createAnalysisParser({
    mapTypes,
    tileableValues,
    cleanText: (value, limit) => typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, limit) : "",
    plainColorName: (value) => value
});

test("analysis parser preserves existing JSON recovery and normalization", () => {
    const response = `\`\`\`json
    {"description":"  Gray stone  ","category":"Rock","tags":["Rough","Stone","Gray","Wall","Surface","rough"],"material":"Stone","map_type":"normal","tileable":"yes","colors":[" gray ","Gray","slate",],"usefulnessScore":4,"usefulnessReason":"Clear, detailed surface texture.",}
    \`\`\``;
    const parsed = parseAnalysisContent(response);
    assert.deepEqual(parsed, {
        description: "Gray stone",
        category: "Rock",
        tags: ["rough", "stone", "gray", "wall", "surface"],
        material: "Stone",
        map_type: "normal",
        tileable: "yes",
        colors: ["gray", "slate"],
        usefulnessScore: 4,
        usefulnessReason: "Clear, detailed surface texture."
    });
});

test("analysis schema keeps required fields strict and parser rejects incomplete tags", () => {
    const schema = createAnalysisSchema({ mapTypes, tileableValues });
    assert.deepEqual(schema.required, ["description", "category", "tags", "material", "map_type", "tileable", "colors", "usefulnessScore", "usefulnessReason"]);
    assert.equal(schema.properties.usefulnessScore.minimum, 1);
    assert.equal(schema.properties.usefulnessScore.maximum, 5);
    assert.equal(schema.properties.usefulnessReason.maxLength, 160);
    assert.equal(schema.additionalProperties, false);
    assert.throws(() => parseAnalysisContent({
        description: "A rock",
        category: "Rock",
        tags: ["stone", "rough", "gray", "wall"],
        material: "Stone",
        map_type: "normal",
        tileable: "yes",
        colors: [],
        usefulnessScore: 3,
        usefulnessReason: "Usable texture."
    }), /at least five distinct searchable tags/);
    assert.throws(() => parseAnalysisContent({
        description: "A rock",
        category: "Rock",
        tags: ["stone", "rough", "gray", "wall", "surface"],
        material: "Stone",
        map_type: "normal",
        tileable: "yes",
        colors: [],
        usefulnessScore: 6,
        usefulnessReason: "Usable texture."
    }), /integer usefulness score from 1 to 5/);
    assert.equal(parseAnalysisContent({
        description: "A rock",
        category: "Rock",
        tags: ["stone", "rough", "gray", "wall", "surface"],
        material: "Stone",
        map_type: "normal",
        tileable: "yes",
        colors: [],
        usefulnessScore: 3,
        usefulnessReason: "Detailed surface\nwith visible blur."
    }).usefulnessReason, "Detailed surface with visible blur.");
});
test("a category is always reduced to one word", () => {
    const cases = {
        "Texture / Fur / Sheepskin": "Fur",
        "Fabric Texture": "Fabric",
        "Textile / Fabric": "Textile",
        "Upholstery / Interior Trim": "Upholstery",
        "Interior Trim": "Trim",
        "Nature / Wood / Bark": "Wood",
        "Textures > Materials": "other",
        "Texture": "other",
        "sci-fi": "sci-fi",
        "UI": "UI",
        "metal": "metal"
    };
    for (const [input, expected] of Object.entries(cases)) assert.equal(singleWordCategory(input), expected, input);
    const parsed = parseAnalysisContent(JSON.stringify({ description: "Grey fur", category: "Texture / Fur / Sheepskin", tags: ["a", "b", "c", "d", "e"], usefulnessScore: 5, usefulnessReason: "Good." }));
    assert.equal(parsed.category, "Fur");
});
