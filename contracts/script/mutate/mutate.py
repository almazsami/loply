# Mutation check: breaks LoplyMandates.sol one way at a time and confirms the test suite fails.
# Usage (from contracts/): python3 script/mutate/mutate.py [mutant name ...]
# The source file is always restored, even on error.
import subprocess, shutil, sys
import os
ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
SRC = os.path.join(ROOT, "src", "LoplyMandates.sol")
orig = open(SRC).read()
M_ALL = [
 ("no TooEarly check", "if (last != 0 && block.timestamp < last + m.period) return Reason.TooEarly;", ""),
 ("cap off-by-one", "if (amount > m.maxAmountPerCharge)", "if (amount > uint256(m.maxAmountPerCharge) + 1)"),
 ("expiry off-by-one", "if (block.timestamp >= m.expiry)", "if (block.timestamp > m.expiry)"),
 ("never exhausts", "if (chargesDone == m.maxCharges) m.status = MandateStatus.Exhausted;", ""),
 ("no rollback of counter", "            m.chargesDone = chargesDone - 1;\n", ""),
 ("no rollback of time", "            m.lastChargedAt = prevLastChargedAt;\n", ""),
 ("no OutOfGas guard", "if (!ok && gasleft() <= gasBefore / 63) revert OutOfGas();", ""),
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
 ("no transfer gas reserve", "if (gasBefore < TRANSFER_GAS_RESERVE) revert OutOfGas();", ""),
 ("no re-propose cancel event", "if (replaced != address(0)) emit TreasuryProposalCancelled(replaced);", ""),
 ("guardian cannot veto", "        if (msg.sender != guardian && msg.sender != owner()) revert NotGuardianOrOwner();\n        address cancelled", "        _checkOwner();\n        address cancelled"),
 ("anyone can veto", "        if (msg.sender != guardian && msg.sender != owner()) revert NotGuardianOrOwner();\n        address cancelled", "        address cancelled"),
 ("no counter ceiling", "if (m.chargesDone == type(uint16).max) return Reason.ChargesExhausted;", ""),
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
