const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { openUniqueFile } = require("../lib/files");

test("reserves collision-free output paths without truncating existing files", async () => {
  const directory = await fs.mkdtemp(path.join(process.env.TMPDIR || os.tmpdir(), "lsdm-files-"));
  try {
    await fs.writeFile(path.join(directory, "video.mp4"), "keep");
    const first = await openUniqueFile(directory, "video.mp4");
    const second = await openUniqueFile(directory, "video.mp4");
    await first.handle.writeFile("first");
    await second.handle.writeFile("second");
    await first.handle.close();
    await second.handle.close();
    assert.equal(first.fileName, "video (1).mp4");
    assert.equal(second.fileName, "video (2).mp4");
    assert.equal(await fs.readFile(path.join(directory, "video.mp4"), "utf8"), "keep");
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});
