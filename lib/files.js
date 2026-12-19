const fs = require("node:fs/promises");
const path = require("node:path");

async function openUniqueFile(directory, fileName, maxAttempts = 10000) {
  const ext = path.extname(fileName);
  const stem = ext ? fileName.slice(0, -ext.length) : fileName;
  for (let suffix = 0; suffix < maxAttempts; suffix++) {
    const candidate = suffix === 0 ? fileName : `${stem} (${suffix})${ext}`;
    const fullPath = path.join(directory, candidate);
    try {
      const handle = await fs.open(fullPath, "wx");
      return { fileName: candidate, path: fullPath, handle };
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
    }
  }
  throw new Error("Could not allocate a unique download filename");
}

module.exports = { openUniqueFile };
