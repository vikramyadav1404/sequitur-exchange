# Bug diary

Real bugs found by the tests, with the shrunk counterexample, root cause and fix.
Only real bugs go here. Injected bugs used to check that the tests work are NOT bugs and are not listed.

_No real bugs found by the property tests so far._

How to add an entry when a property fails:
1. Copy the "Minimal command sequence" and the `PROP_SEED=... PROP_PATH=...` line from the failure.
2. Reproduce: `PROP_SEED=<seed> PROP_PATH=<path> npm run test:prop`
3. Write: counterexample · root cause · fix · which test now covers it.
