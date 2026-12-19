module.exports = {
  testEnvironment: "jsdom",
  transform: {
    "^.+\\.(ts|tsx)$": [
      "ts-jest",
      {
        tsconfig: "tsconfig.json"
      }
    ]
  },
  testMatch: ["<rootDir>/test/**/*.test.ts"],
  moduleFileExtensions: ["ts", "js", "json"],
  moduleNameMapper: {
    // Sources import "./x.js" (the emitted name) for "./x.ts".
    "^(\\.{1,2}/.*)\\.js$": "$1",
    "^kakoune-core-js$": "<rootDir>/../kakoune-core/src/index.ts",
    "^kakoune-wasm$": "<rootDir>/../kakoune-wasm/src/index.ts"
  },
  transformIgnorePatterns: ["/node_modules/(?!kakoune-core-js/)"],
  clearMocks: true
};
