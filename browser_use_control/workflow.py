"""Validate every step before issuing the first browser action."""

import time
from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field, model_validator

from .tools import tool


class Control(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    role: str = Field(min_length=1)
    name: str = Field(min_length=1)
    frame_url: str = ""
    scope_role: str = ""
    scope_name: str = ""

    @model_validator(mode="after")
    def validate_scope(self):
        if bool(self.scope_role) != bool(self.scope_name):
            raise ValueError("Specify both scope role and scope name.")
        return self


class BrowserStep(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    action: Literal["click", "fill", "inspect"]
    target: Control
    text: str | None = Field(default=None, max_length=100000)
    check: Control | None = None
    property: Literal["checked", "disabled", "text"]
    expected: bool | str

    @model_validator(mode="after")
    def validate_input(self):
        if (self.action == "fill") != (self.text is not None):
            raise ValueError("Provide replacement text for fill actions only.")
        return self


class Workflow:
    @tool
    def run_browser_steps(
        self, steps: Annotated[list[BrowserStep], Field(min_length=1, max_length=12)]
    ) -> dict:
        """Run 1–12 checked actions in order. Stop at the first unconfirmed state."""
        for completed, step in enumerate(steps):
            target = step.target.model_dump()
            if step.action == "fill":
                result = self.fill_control(**target, text=step.text)
            elif step.action == "click":
                result = self.click_control(**target)
            else:
                result = self.inspect_control(**target)
            if result["status"] != "success" or (
                step.action == "fill" and result.get("verification") != "passed"
            ):
                return {
                    "status": "error",
                    "completed": completed,
                    "detail": result,
                    "verification": "unconfirmed",
                }
            check = step.check or step.target
            deadline = time.monotonic() + 3
            while True:
                observed = self.inspect_control(**check.model_dump())
                actual = observed.get(step.property)
                if (
                    step.property == "checked"
                    and isinstance(step.expected, bool)
                    and actual in ("true", "false")
                ):
                    actual = actual == "true"
                if observed["status"] == "success" and actual == step.expected:
                    break
                if time.monotonic() >= deadline:
                    return {
                        "status": "error",
                        "completed": completed,
                        "verification": "unconfirmed",
                        "error": "Expected control state was not observed.",
                    }
                time.sleep(0.1)
        return {"status": "success", "completed": len(steps), "verification": "passed"}
