r"""Dump az's full command table (core + installed extensions) as JSON on stdout.

Run with az's own interpreter in isolated mode:
    "<CLI2>\python.exe" -I az_dump_commands.py
Output: {"commands": [...], "skipped": ["<command>: <error>", ...]}
"""
import argparse
import contextlib
import io
import json
import math
import sys
import warnings

warnings.filterwarnings("ignore")


def text(value):
    if value is None:
        return None
    value = str(value).strip()
    return value or None


def option_strings(settings):
    out = []
    for opt in settings.get("options_list") or []:
        # Deprecated options are wrapper objects that keep the real flag in .target
        out.append(str(getattr(opt, "target", opt)))
    return [o for o in out if o.startswith("-")]


def dump_arg(dest, arg, help_params):
    settings = arg.type.settings
    if settings.get("help") == argparse.SUPPRESS:
        return None
    options = option_strings(settings)
    if not options:
        return None
    hp = help_params.get(max(options, key=len))
    choices = settings.get("choices")
    action = settings.get("action")
    default = settings.get("default")
    if not isinstance(default, (str, int, float, bool, type(None))):
        default = None
    elif isinstance(default, float) and not math.isfinite(default):
        default = None  # NaN/inf would serialize as bare NaN, which is not JSON
    return {
        "dest": dest,
        "options": options,
        "required": bool(settings.get("required") or getattr(hp, "required", False)),
        "choices": [str(c) for c in choices] if choices else None,
        "default": default,
        "help": text(getattr(hp, "short_summary", None)) or text(settings.get("help")) or "",
        "nargs": text(settings.get("nargs")),
        "action": text(action if isinstance(action, str) else getattr(action, "__name__", None)),
        "type_name": getattr(settings.get("type"), "__name__", None),
        "group": text(getattr(hp, "group_name", None)) or text(settings.get("arg_group")),
    }


def dump_command(name, cmd, help_file):
    help_params = {}
    for p in getattr(help_file, "parameters", None) or []:
        for token in str(getattr(p, "name", "")).split():
            help_params[token] = p
    args = [a for a in (dump_arg(d, arg, help_params) for d, arg in cmd.arguments.items()) if a]
    examples = []
    for ex in getattr(help_file, "examples", None) or []:
        title = text(getattr(ex, "short_summary", None) or getattr(ex, "name", None))
        command = text(getattr(ex, "command", None) or getattr(ex, "text", None))
        if title and command:
            examples.append({"title": title, "command": command})
    return {
        "name": name,
        "summary": text(getattr(help_file, "short_summary", None)),
        "description": text(getattr(help_file, "long_summary", None)),
        "examples": examples,
        "preview": bool(getattr(cmd, "preview_info", None)),
        "experimental": bool(getattr(cmd, "experimental_info", None)),
        "deprecated": bool(getattr(cmd, "deprecate_info", None)),
        "args": args,
    }


def main():
    from azure.cli.core import get_default_cli
    from azure.cli.core.file_util import create_invoker_and_load_cmds_and_args, get_all_help

    cli = get_default_cli()
    skipped = []
    with contextlib.redirect_stdout(io.StringIO()):
        create_invoker_and_load_cmds_and_args(cli)
        try:
            help_files = get_all_help(cli)
        except Exception as ex:  # summaries are nice to have; the table is what matters
            skipped.append(f"(help): {ex}")
            help_files = []
    table = cli.invocation.commands_loader.command_table
    helps = {getattr(h, "command", None): h for h in help_files}
    commands = []
    for name in sorted(table):
        try:
            commands.append(dump_command(name, table[name], helps.get(name)))
        except Exception as ex:  # one broken command must not sink the dump
            skipped.append(f"{name}: {ex}")
    sys.stdout.reconfigure(encoding="utf-8")
    json.dump({"commands": commands, "skipped": skipped}, sys.stdout, allow_nan=False)


if __name__ == "__main__":
    main()
