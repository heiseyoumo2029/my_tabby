"""CI-only pane: deterministic edge markers; never writes to a user's session."""
import os
import sys
import time

last = None
side = sys.argv[1]
while True:
    cols, rows = os.get_terminal_size()
    if (cols, rows) != last and cols >= 8:
        last = (cols, rows)
        frame = ['\033[?25l\033[2J']
        for y in range(rows):
            mid = ('%02d' % y).center(cols - 2, '.')
            frame.append('\033[%d;1H%s%s%s' % (y + 1, side, mid, chr(65 + y % 26)))
        sys.stdout.write(''.join(frame))
        sys.stdout.flush()
    time.sleep(0.03)
