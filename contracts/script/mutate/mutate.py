# Mutation check: breaks LoplyMandates.sol one way at a time and confirms the test suite fails.
# Usage (from contracts/): python3 script/mutate/mutate.py [mutant name ...]
# The source file is always restored, even on error.
import subprocess, shutil, sys
import os
ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
SRC = os.path.join(ROOT, "src", "LoplyMandates.sol")
orig = open(SRC).read()
M_ALL = [
 # --- period window (ADR 0003) ---
 ("every charge opens a window", "return start == 0 || block.timestamp >= start + m.period;", "return true;"),
 ("window boundary off-by-one", "return start == 0 || block.timestamp >= start + m.period;", "return start == 0 || block.timestamp > start + m.period;"),
 ("no per-window total check", "if (charged >= cap || amount > cap - charged) return Reason.PeriodLimitExceeded;", ""),
 ("per-window total off-by-one", "amount > cap - charged)", "amount > cap - charged + 1)"),
 ("no lowered-cap guard", "if (charged >= cap || amount > cap - charged)", "if (amount > cap - charged)"),
 ("new window keeps old total", "windowTotal = uint96(amount);", "windowTotal = m.chargedInWindow + uint96(amount);"),
 ("cycle not counted", "m.cyclesDone = prevCycles + 1;", ""),
 ("maxCycles off-by-one", "if (maxCycles != 0 && cycles >= maxCycles)", "if (maxCycles != 0 && cycles > maxCycles)"),
 ("no rollback of window total", "            m.chargedInWindow = prevCharged;\n", ""),
 ("no rollback of window start", "            m.windowStart = prevWindowStart;\n", ""),
 ("no rollback of cycles", "            m.cyclesDone = prevCycles;\n", ""),
 ("no cap check on new window", "if (cycles == type(uint16).max) return Reason.ChargesExhausted;\n            if (amount > cap) return Reason.AmountAboveCap;", "if (cycles == type(uint16).max) return Reason.ChargesExhausted;"),
 ("no counter ceiling", "if (cycles == type(uint16).max) return Reason.ChargesExhausted;", ""),
 # --- cap bounded by price ---
 ("cap may be below price", "if (capPerPeriod < price || capPerPeriod > _maxCap(price))", "if (capPerPeriod > _maxCap(price))"),
 ("no cap upper bound on create", "if (capPerPeriod < price || capPerPeriod > _maxCap(price))", "if (capPerPeriod < price)"),
 ("no cap upper bound on update", "if (newCap == 0 || newCap > _maxCap(m.price))", "if (newCap == 0)"),
 ("zero price allowed", "if (price == 0 || price > type(uint96).max) revert InvalidPrice();", "if (price > type(uint96).max) revert InvalidPrice();"),
 ("multiplier unbounded", "if (newBps < MIN_CAP_MULTIPLIER_BPS || newBps > MAX_CAP_MULTIPLIER_BPS) revert InvalidMultiplier();", ""),
 ("max cap not clipped", "if (maxCap > type(uint96).max) maxCap = type(uint96).max;", ""),
 ("multiplier ignored", "maxCap = price * capMultiplierBps / BPS;", "maxCap = price * 2;"),
 # --- carried over from stage 1 ---
 ("expiry off-by-one", "if (block.timestamp >= m.expiry)", "if (block.timestamp > m.expiry)"),
 ("no OutOfGas guard", "if (!ok && gasleft() <= gasBefore / 63) revert OutOfGas();", ""),
 ("no transfer gas reserve", "if (gasBefore < TRANSFER_GAS_RESERVE) revert OutOfGas();", ""),
 ("charge not pausable", "        onlyKeeper\n        whenNotPaused\n        nonReentrant\n    {", "        onlyKeeper\n        nonReentrant\n    {"),
 ("charge not keeper-only", "        external\n        onlyKeeper\n        whenNotPaused\n        nonReentrant\n    {", "        external\n        whenNotPaused\n        nonReentrant\n    {"),
 ("any caller edits mandate", "if (m.payer != msg.sender) revert NotPayer();", ""),
 ("cancel reentrant", "function cancelByPayer(uint256 mandateId) external nonReentrant {", "function cancelByPayer(uint256 mandateId) external {"),
 ("period min off-by-one", "if (period < MIN_PERIOD)", "if (period <= MIN_PERIOD)"),
 ("timelock off-by-one", "if (block.timestamp < pendingTreasuryEta)", "if (block.timestamp <= pendingTreasuryEta)"),
 ("no whitelist on charge", "if (!tokenAllowed[m.token]) return Reason.TokenNotAllowed;", ""),
 ("zero amount allowed", "if (amount == 0) return Reason.ZeroAmount;", ""),
 ("preview skips allowance", "if (token.allowance(m.payer, address(this)) < amount) return (false, Reason.InsufficientAllowance);", ""),
 ("batch miscounts", "                ++succeeded;", "                succeeded += 2;"),
 ("no re-propose cancel event", "if (replaced != address(0)) emit TreasuryProposalCancelled(replaced);", ""),
 # --- createMandateWithSig (ADR 0005) ---
 ("sig: no deadline check", "if (block.timestamp > deadline) revert SignatureExpired();", ""),
 ("sig: deadline off-by-one", "if (block.timestamp > deadline) revert SignatureExpired();", "if (block.timestamp >= deadline) revert SignatureExpired();"),
 ("sig: signature not checked", "if (!_isValidPayerSignature(payer, digest, signature)) revert InvalidSignature();", ""),
 ("sig: nonce not used", "        _useCheckedNonce(payer, nonce);\n", ""),
 ("sig: nonce not in digest", "abi.encode(MANDATE_AUTHORIZATION_TYPEHASH, payer, terms, nonce, deadline)", "abi.encode(MANDATE_AUTHORIZATION_TYPEHASH, payer, terms, deadline)"),
 ("sig: payer not in digest", "abi.encode(MANDATE_AUTHORIZATION_TYPEHASH, payer, terms, nonce, deadline)", "abi.encode(MANDATE_AUTHORIZATION_TYPEHASH, terms, nonce, deadline)"),
 ("sig: no allowance check", "if (IERC20(terms.token).allowance(payer, address(this)) < terms.price) revert InsufficientAllowance();", ""),
 ("sig: allowance off-by-one", "allowance(payer, address(this)) < terms.price)", "allowance(payer, address(this)) <= terms.price)"),
 ("sig: permit failure reverts", "                catch {}", "                catch { revert InvalidSignature(); }"),
 ("sig: permit skipped", "        if (permit.v != 0) {", "        if (false) {"),
 ("sig: payer is relayer", "            payer,\n            terms.token,", "            msg.sender,\n            terms.token,"),
 ("sig: not pausable", "    ) external whenNotPaused nonReentrant returns (uint256 mandateId) {\n        if (block.timestamp > deadline)", "    ) external nonReentrant returns (uint256 mandateId) {\n        if (block.timestamp > deadline)"),
 ("sig: no 1271 fallback", "return payer.code.length != 0 && SignatureChecker", "return false && SignatureChecker"),
 ("sig: 1271 only for contracts", "if (err == ECDSA.RecoverError.NoError && recovered == payer) return true;", "if (payer.code.length == 0 && err == ECDSA.RecoverError.NoError && recovered == payer) return true;"),
 ("sig: recover error ignored", "if (err == ECDSA.RecoverError.NoError && recovered == payer) return true;", "if (recovered == payer) return true;"),
 ("sig: reentrant", "    ) external whenNotPaused nonReentrant returns (uint256 mandateId) {\n        if (block.timestamp > deadline)", "    ) external whenNotPaused returns (uint256 mandateId) {\n        if (block.timestamp > deadline)"),
 ("anyone can veto", "        if (msg.sender != guardian && msg.sender != owner()) revert NotGuardianOrOwner();\n        address cancelled", "        address cancelled"),
]
M = [m for m in M_ALL if len(sys.argv) < 2 or m[0] in sys.argv[1:]]
survived = []
try:
    for name, a, b in M:
        assert orig.count(a) == 1, f"pattern not unique: {name}"
        open(SRC, "w").write(orig.replace(a, b))
        r = subprocess.run(["forge", "test"], cwd=ROOT, capture_output=True, text=True)
        killed = r.returncode != 0
        fails = [l.split("]")[1].split("(")[0].strip() for l in r.stdout.splitlines() if l.startswith("[FAIL")]
        print(("KILLED  " if killed else "SURVIVED") + f"  {name:28s} {len(fails)} failing: {', '.join(fails[:3])}")
        if not killed: survived.append(name)
finally:
    open(SRC, "w").write(orig)
print("survived:", survived)
