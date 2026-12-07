"""Consistency check of the Sokami documents.

Usage: python -I -X utf8 scripts/check-docs.py <repo-root> <output-json> [--skip-missing-references]
Exits with 1 when there are failures, 0 otherwise.

Checks, without modifying the repository:
- local link targets and heading anchors in Markdown files
- href/src targets and #id anchors in the two HTML files
- reference-style labels in Markdown (undefined uses, unused definitions)
- T/D/P/A entry ids in version records (duplicates, dangling #id links)
- F-drive evidence paths mentioned in links
"""
import json
import os
import re
import sys
from urllib.parse import unquote

args = [a for a in sys.argv[1:] if a != '--skip-missing-references']
skip_missing_references = ('--skip-missing-references' in sys.argv[1:])
if len(args) != 2:
    sys.stderr.write('Usage: python -I -X utf8 scripts/check-docs.py <repo-root> <output-json> [--skip-missing-references]\n')
    sys.exit(2)
root = os.path.abspath(args[0])
out_path = args[1]
references_dir = os.path.normpath(os.path.join(root, '.references'))
allow_missing_references = skip_missing_references or not os.path.isdir(references_dir)

# Checkouts, dependencies and generated output are not documents of this repository.
SKIP_DIRS = {'.git', '.gradle', '.references', 'build', 'dist', 'node_modules', 'out', 'release'}


def walk(exts):
    for base, dirs, files in os.walk(root):
        dirs[:] = [d for d in dirs if d not in SKIP_DIRS]
        for name in files:
            if os.path.splitext(name)[1].lower() in exts:
                yield os.path.join(base, name)


def rel(path):
    return os.path.relpath(path, root).replace('\\', '/')


def strip_code(text):
    """Remove fenced code blocks and inline code so sample text is not parsed as links."""
    text = re.sub(r'(?ms)^```.*?^```[ \t]*$', '', text)
    text = re.sub(r'`[^`\n]*`', '', text)
    return text


def slug(heading):
    """GitHub-style heading slug."""
    h = heading.strip().lower()
    h = re.sub(r'<[^>]+>', '', h)
    h = re.sub(r'\[([^\]]*)\]\([^)]*\)', r'\1', h)
    h = h.replace('`', '')
    h = re.sub(r'[^\w\- ]', '', h, flags=re.UNICODE)
    return h.replace(' ', '-')


md_files = sorted(walk({'.md'}))
html_files = sorted(walk({'.html'}))

anchors = {}
for path in md_files:
    text = open(path, encoding='utf-8').read()
    body = re.sub(r'(?ms)^```.*?^```[ \t]*$', '', text)
    seen = {}
    found = set()
    for m in re.finditer(r'(?m)^(#{1,6})\s+(.+?)\s*$', body):
        s = slug(m.group(2))
        n = seen.get(s, 0)
        seen[s] = n + 1
        found.add(s if n == 0 else '%s-%d' % (s, n))
    anchors[path] = found

html_ids = {}
for path in html_files:
    text = open(path, encoding='utf-8').read()
    html_ids[path] = set(re.findall(r'\sid="([^"]+)"', text))

failures = []
stats = {'markdownFiles': len(md_files), 'htmlFiles': len(html_files),
         'localLinks': 0, 'anchorLinks': 0, 'externalLinks': 0, 'driveLinks': 0,
         'skippedReferenceLinks': 0}


def is_under_references(path):
    try:
        return os.path.commonpath([references_dir, os.path.normpath(path)]) == references_dir
    except ValueError:
        return False


def check_target(src, target, kind):
    target = target.strip()
    if not target or target.startswith(('http://', 'https://', 'mailto:', 'data:')):
        if not target.startswith('data:'):
            stats['externalLinks'] += 1
        return
    if re.match(r'^[A-Za-z]:[\\/]', target):
        stats['driveLinks'] += 1
        p = re.sub(r':\d+(-\d+)?$', '', target)
        if not os.path.exists(p):
            failures.append({'file': rel(src), 'kind': kind, 'target': target, 'problem': 'drive path missing'})
        return
    path_part, _, frag = target.partition('#')
    path_part = unquote(path_part)
    frag = unquote(frag)
    if not path_part:
        dest = src
    elif kind == 'html' and path_part.startswith('/'):
        dest = os.path.normpath(os.path.join(os.path.dirname(src), path_part.lstrip('/')))
    else:
        dest = os.path.normpath(os.path.join(os.path.dirname(src), path_part))
    if is_under_references(dest) and allow_missing_references and (skip_missing_references or not os.path.exists(dest)):
        stats['skippedReferenceLinks'] += 1
        return
    stats['localLinks'] += 1
    if not os.path.exists(dest):
        failures.append({'file': rel(src), 'kind': kind, 'target': target, 'problem': 'file missing'})
        return
    if frag:
        stats['anchorLinks'] += 1
        if dest in anchors:
            if frag.lower() not in anchors[dest]:
                failures.append({'file': rel(src), 'kind': kind, 'target': target, 'problem': 'anchor missing'})
        elif dest in html_ids:
            if frag not in html_ids[dest]:
                failures.append({'file': rel(src), 'kind': kind, 'target': target, 'problem': 'html id missing'})


label_report = {}
for path in md_files:
    raw = open(path, encoding='utf-8').read()
    text = strip_code(raw)
    defs = {}
    for m in re.finditer(r'(?m)^\[([^\]]+)\]:\s*(\S+)', text):
        defs[m.group(1).lower()] = m.group(2)
    body = re.sub(r'(?m)^\[([^\]]+)\]:\s*\S+.*$', '', text)
    for m in re.finditer(r'(?<!\!)\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)', body):
        check_target(path, m.group(1), 'inline')
    for m in re.finditer(r'!\[[^\]]*\]\(([^)\s]+)\)', body):
        check_target(path, m.group(1), 'image')
    used = set()
    undefined = set()
    for m in re.finditer(r'\[([^\]]+)\]\[([^\]]*)\]', body):
        label = (m.group(2) or m.group(1)).lower()
        used.add(label)
        if label not in defs:
            undefined.add(label)
    without_full = re.sub(r'\[[^\]]+\]\[[^\]]*\]', '', body)
    without_inline = re.sub(r'\[[^\]]*\]\([^)]*\)', '', without_full)
    for m in re.finditer(r'\[([^\]\[]+)\]', without_inline):
        label = m.group(1).lower()
        if label in defs:
            used.add(label)
        elif re.fullmatch(r'[a-z]+-?[a-z]*\d+|eng-[a-z\-]+', label):
            undefined.add(label)
    for label, target in defs.items():
        check_target(path, target, 'reference')
    unused = sorted(set(defs) - used)
    if defs or undefined:
        label_report[rel(path)] = {'defined': len(defs), 'used': len(used & set(defs)),
                                   'unused': unused, 'undefined': sorted(undefined)}

for path in html_files:
    text = open(path, encoding='utf-8').read()
    for m in re.finditer(r'\s(?:href|src)="([^"]+)"', text):
        check_target(path, m.group(1), 'html')

id_report = {}
for path in md_files:
    if '/versions/' not in rel(path) or os.path.basename(path) == 'README.md':
        continue
    text = open(path, encoding='utf-8').read()
    ids = re.findall(r'(?m)^###\s+([TDPA]\d{3})\s*$', text)
    dup = sorted({i for i in ids if ids.count(i) > 1})
    mentioned = set(re.findall(r'\b([TDPA]\d{3})\b', text))
    id_report[rel(path)] = {'count': len(ids), 'duplicates': dup,
                            'mentionedWithoutEntry': sorted(mentioned - set(ids))}

result = {**stats, 'failures': failures, 'referenceLabels': label_report, 'versionIds': id_report}
with open(out_path, 'w', encoding='utf-8') as f:
    json.dump(result, f, ensure_ascii=False, indent=2)
print(json.dumps(result, ensure_ascii=False, indent=2))
sys.exit(1 if failures else 0)
