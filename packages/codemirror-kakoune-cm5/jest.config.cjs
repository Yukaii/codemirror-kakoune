module.exports = {
  testEnvironment: "jsdom",
  transform: {
    "^.+\\.ts$": [
      "ts-jest",
      {
        tsconfig: {
          target: "ES2022",
          module: "CommonJS",
          moduleResolution: "Node",
          strict: true,
          esModuleInterop: true,
          types: ["jest"]
        }
      }
    ]
  },
  testMatch: ["<rootDir>/test/**/*.test.ts"],
  setupFilesAfterEnv: ["<rootDir>/test/setup.ts"],
  moduleFileExtensions: ["ts", "js", "json"],
  moduleNameMapper: {
    // Sources import "./x.js" (the emitted name) for "./x.ts".
    "^(\\.{1,2}/.*)\\.js$": "$1",
    "^kakoune-core-js$": "<rootDir>/../kakoune-core/src/index.ts",
    "^kakoune-wasm$": "<rootDir>/../kakoune-wasm/src/index.ts"
  },
  clearMocks: true
};
