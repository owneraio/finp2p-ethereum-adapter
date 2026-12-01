module.exports = {
  preset: "ts-jest",
  testEnvironment: "node",
  testTimeout: 60000,
  forceExit: true,
  "roots": [
    "<rootDir>/src",
    "<rootDir>/tests"
  ],
  "testMatch": [
    "<rootDir>/tests/onchain-redeem.test.+(ts|tsx|js)",
    "<rootDir>/tests/network-accounts.test.+(ts|tsx|js)",
    "<rootDir>/tests/onchain-capabilities.test.+(ts|tsx|js)",
    "<rootDir>/tests/nonce-recovery.test.+(ts|tsx|js)",
    "<rootDir>/tests/signer-nonce-read.test.+(ts|tsx|js)",
    "<rootDir>/tests/permit2-swap-config.test.+(ts|tsx|js)",
    "<rootDir>/tests/swap-deadline.test.+(ts|tsx|js)"
  ],
  "transform": {
    "^.+\\.(ts|tsx)$": "ts-jest"
  }
};
