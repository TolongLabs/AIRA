"""What a terminal shows after the control sequences that `aira` uses. Any other sequence is an error."""
import re

TOKENS = re.compile(r"\x1b\[([0-9;]*)([A-Za-z])|(\r)|(\n)|([^\x1b\r\n])", re.S)


class Screen:
    def __init__(self, columns=80, lines=24):
        self.columns, self.lines = columns, lines
        self.rows, self.row, self.column, self.style = [[]], 0, 0, ()

    def feed(self, text):
        end = 0
        for found in TOKENS.finditer(text):
            assert found.start() == end, repr(text[end:found.start()])
            end = found.end()
            values, name, carriage, newline, char = found.groups()
            if carriage:
                self.column = 0
            elif newline:
                self._down()
            elif char:
                if self.column == self.columns:
                    self.column = 0
                    self._down()
                row = self.rows[self.row]
                row.extend([(" ", ())] * (self.column - len(row)))
                row[self.column:self.column + 1] = [(char, self.style)]
                self.column += 1
            elif name == "m":
                self.style = () if values in ("", "0") else (*self.style, values)
            elif name == "A":
                # The cursor stops at the top of the window.
                self.row = max(self.row - int(values or 1), len(self.rows) - self.lines, 0)
            elif name == "B":
                self.row = min(self.row + int(values or 1), len(self.rows) - 1)
            elif name == "K" and values == "2":
                self.rows[self.row] = []
            elif name == "J" and not values:
                del self.rows[self.row + 1:]
                self.rows[self.row] = self.rows[self.row][:self.column]
            else:
                raise AssertionError(found.group())
        assert end == len(text), repr(text[end:])
        return self

    def _down(self):
        self.row += 1
        if self.row == len(self.rows):
            self.rows.append([])

    @property
    def text(self):
        return "\n".join("".join(char for char, _ in row).rstrip() for row in self.rows)
