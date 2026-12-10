#!/usr/bin/env python3
"""Trace sanitiser for the AT2-QA-001 evidence (local QA only).

Playwright traces record every request, including the Authorization header, login responses (which contain
the session token) and request bodies (which contain the passwords typed into forms). They must not be shared
as they are. This tool NEVER changes the originals: it writes a sanitised copy of each trace.zip under
<evidence base>/sanitized-traces/ (same relative path) and can re-scan any folder to prove nothing sensitive is left.

  python e2e/tools/sanitize-traces.py scan <folder>                  report secret-shaped content, change nothing
  python e2e/tools/sanitize-traces.py sanitize <evidence base>       write sanitised copies, then verify them
  python e2e/tools/sanitize-traces.py verify <folder>                scan + check every archive still opens and parses

Redacted: JWT-shaped strings, values of password-type fields (plain or JSON-escaped), Authorization and Cookie
header values. Everything else is kept so the trace stays usable.
"""
import glob
import json
import os
import re
import sys
import zipfile

JWT = re.compile(rb'eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}')
PASSWORD_FIELD = re.compile(rb'(\\*"(?:password|confirmPassword|currentPassword|newPassword)\\*"\s*:\s*\\*")([^"\\]+)')
HEADER_VALUE = re.compile(rb'("name":"(?:[Aa]uthorization|[Cc]ookie|[Ss]et-[Cc]ookie)","value":")([^"]*)')

SCANS = {
    'jwt': JWT,
    'password-value': re.compile(rb'\\*"(?:password|confirmPassword|currentPassword|newPassword)\\*"\s*:\s*\\*"(?!\[REDACTED\])[^"\\]+'),
    'auth-or-cookie-header-value': re.compile(rb'"name":"(?:[Aa]uthorization|[Cc]ookie|[Ss]et-[Cc]ookie)","value":"(?!\[REDACTED\])[^"]+'),
}


def clean(data: bytes) -> bytes:
    data = JWT.sub(b'[REDACTED_JWT]', data)
    data = PASSWORD_FIELD.sub(lambda m: m.group(1) + b'[REDACTED]', data)
    data = HEADER_VALUE.sub(lambda m: m.group(1) + b'[REDACTED]', data)
    return data


def archives(folder: str):
    return sorted(glob.glob(os.path.join(folder, '**', 'trace.zip'), recursive=True))


def scan(folder: str) -> dict:
    result = {'archives': 0, 'archivesWithFindings': 0, 'findings': {k: 0 for k in SCANS}}
    for path in archives(folder):
        result['archives'] += 1
        hit = False
        with zipfile.ZipFile(path) as z:
            for info in z.infolist():
                data = z.read(info.filename)
                for kind, pattern in SCANS.items():
                    n = len(pattern.findall(data))
                    if n:
                        hit = True
                        result['findings'][kind] += n
        result['archivesWithFindings'] += 1 if hit else 0
    return result


def check_parses(folder: str) -> list:
    """Every trace event / network line must still be valid JSON, so the Playwright trace viewer can read it."""
    broken = []
    for path in archives(folder):
        with zipfile.ZipFile(path) as z:
            if z.testzip() is not None:
                broken.append((path, 'zip integrity'))
                continue
            for info in z.infolist():
                if info.filename.endswith(('.trace', '.network')):
                    for number, line in enumerate(z.read(info.filename).splitlines(), 1):
                        if line.strip():
                            try:
                                json.loads(line)
                            except ValueError:
                                broken.append((path, f'{info.filename} line {number}'))
                                break
    return broken


def sanitize(base: str) -> int:
    out_root = os.path.join(base, 'sanitized-traces')
    originals = [p for p in archives(base) if os.sep + 'sanitized-traces' + os.sep not in p]
    for path in originals:
        relative = os.path.relpath(path, base)
        target = os.path.join(out_root, relative)
        os.makedirs(os.path.dirname(target), exist_ok=True)
        with zipfile.ZipFile(path) as source, zipfile.ZipFile(target, 'w', zipfile.ZIP_DEFLATED) as sink:
            for info in source.infolist():
                sink.writestr(info.filename, clean(source.read(info.filename)))
    return len(originals)


def main() -> int:
    if len(sys.argv) != 3 or sys.argv[1] not in ('scan', 'sanitize', 'verify'):
        print(__doc__)
        return 2
    command, folder = sys.argv[1], sys.argv[2]
    if command == 'scan':
        print(json.dumps(scan(folder), indent=2))
        return 0
    if command == 'sanitize':
        count = sanitize(folder)
        print(f'sanitised {count} archives into {os.path.join(folder, "sanitized-traces")}')
        folder = os.path.join(folder, 'sanitized-traces')
    report = scan(folder)
    broken = check_parses(folder)
    print(json.dumps({'scan': report, 'unreadableArchives': len(broken), 'details': broken[:5]}, indent=2))
    clean_ok = report['archivesWithFindings'] == 0 and not broken
    print('VERIFIED CLEAN' if clean_ok else 'NOT CLEAN')
    return 0 if clean_ok else 1


if __name__ == '__main__':
    sys.exit(main())
