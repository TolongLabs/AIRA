"""Run a command and end its whole process group at a limit, also when the caller has died. The caller starts this as
the leader of a group of its own (scripts/updater/ops.ts)."""
import os
import signal
import subprocess
import sys

signal.signal(signal.SIGALRM, lambda *_: os.killpg(0, signal.SIGKILL))
signal.setitimer(signal.ITIMER_REAL, float(sys.argv[1]))
code = subprocess.call(sys.argv[2:])
sys.exit(code if code >= 0 else 128 - code)
