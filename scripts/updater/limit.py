"""Run a command and end its whole process group at a limit, also when the caller has died. The caller starts this as
the leader of a group of its own (scripts/updater/ops.ts)."""
import os
import signal
import subprocess
import sys
import time


def others():
    """Whether a process of this group beside this one still runs."""
    group, own = os.getpgrp(), str(os.getpid())
    for name in os.listdir("/proc"):
        if name.isdigit() and name != own:
            try:
                with open(f"/proc/{name}/stat", "rb") as stat:
                    state, _parent, member = stat.read().rsplit(b")", 1)[1].split()[:3]
            except OSError:
                continue
            if int(member) == group and state != b"Z":
                return True
    return False


signal.signal(signal.SIGALRM, lambda *_: os.killpg(0, signal.SIGKILL))
signal.setitimer(signal.ITIMER_REAL, float(sys.argv[1]))
# Inherited descriptors stay open: the updater hands its run lock to the installer this way.
code = subprocess.call(sys.argv[2:], close_fds=False)
# A leader that ends before its descendants does not end the limit.
while others():
    time.sleep(0.02)
sys.exit(code if code >= 0 else 128 - code)
