module.exports = {
  testEnvironment: "node",
  transform: {
    "^.+\\.ts$": [
      "ts-jest",
      {
        tsconfig: {
          target: "ES2022",
          module: "CommonJS",
          strict: true,
          esModuleInterop: true,
          types: ["jest"]
        }
      }
    ]
  },
  testMatch: ["<rootDir>/test/**/*.test.ts"],
  moduleNameMapper: {
    // Sources import "./x.js" (the emitted name) for "./x.ts".
    "^(\\.{1,2}/.*)\\.js$": "$1"
  },
  moduleFileExtensions: ["ts", "js", "json"],
  clearMocks: true
};
