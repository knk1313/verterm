"""Syntax highlighting sample."""
from dataclasses import dataclass


@dataclass
class Pane:
    title: str
    cols: int = 80

    def describe(self) -> str:
        return f"{self.title} ({self.cols} cols)"


if __name__ == "__main__":
    print(Pane("terminal").describe())
