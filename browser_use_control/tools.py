"""Explicit agent tool registration and strict, JSON-compatible arguments."""

from copy import deepcopy
from functools import wraps
from inspect import signature

from playwright.sync_api import Error
from pydantic import ConfigDict, ValidationError, create_model


def tool(method):
    params = signature(method).parameters
    fields = {
        name: (p.annotation, ... if p.default is p.empty else p.default)
        for name, p in params.items()
        if name != "self"
    }
    model = create_model(
        method.__name__, __config__=ConfigDict(extra="forbid", strict=True), **fields
    )

    @wraps(method)
    def invoke(self, *args, **kwargs):
        try:
            bound = signature(method).bind(self, *args, **kwargs)
            bound.arguments.pop("self")
            values = model.model_validate(bound.arguments)
        except (ValidationError, TypeError):
            return {
                "status": "error",
                "outcome": "not_executed",
                "error": f"Invalid arguments for {method.__name__}.",
            }
        try:
            return method(self, **dict(values))
        except (Error, ValueError, RuntimeError) as error:
            return {
                "status": "error",
                "outcome": "unknown",
                "error": str(error)
                if isinstance(error, ValueError)
                else type(error).__name__ + " during " + method.__name__,
            }

    invoke.schema = {
        "type": "function",
        "function": {
            "name": method.__name__,
            "description": method.__doc__,
            "parameters": model.model_json_schema(),
        },
    }
    return invoke


class AgentTools:
    def __init_subclass__(cls):
        super().__init_subclass__()
        cls._tools = {
            name: method
            for base in reversed(cls.__mro__)
            for name, method in vars(base).items()
            if hasattr(method, "schema") and callable(method)
        }

    @classmethod
    def tools(cls) -> list[dict]:
        """Return independent Chat Completions function definitions."""
        return [deepcopy(method.schema) for method in cls._tools.values()]

    def call(self, name: str, arguments: dict) -> dict:
        """Dispatch only registered actions, never arbitrary attributes."""
        if (
            not isinstance(name, str)
            or name not in self._tools
            or not isinstance(arguments, dict)
            or any(not isinstance(k, str) or k == "self" for k in arguments)
        ):
            return {
                "status": "error",
                "outcome": "not_executed",
                "error": "Unknown tool or invalid arguments.",
            }
        return self._tools[name](self, **arguments)
