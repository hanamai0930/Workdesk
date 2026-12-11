"""Report which checks actually cover a frozen code delivery."""
from pathlib import Path
import json
import re
from hashlib import sha256

from . import workspace


SOURCE = {'.c', '.cc', '.cpp', '.cxx', '.h', '.hpp', '.rs', '.go', '.py', '.js', '.ts', '.cs', '.java'}
BINARY = {'.exe', '.dll', '.so', '.dylib', '.wasm'}
COMPILERS = {'cc', 'c++', 'gcc', 'g++', 'clang', 'clang++', 'zig'}


def evidence_files(spec):
    names = set(spec.get('writable', ())) | set(spec.get('materials', {}))
    return sorted(name for name in names if Path(name).suffix.lower() in SOURCE | BINARY)


def fingerprints(root, names):
    try:
        return {name: record['sha256'] for name, record in workspace.current_manifest(root, names).items()}
    except (OSError, ValueError):
        return None  # An unreadable input cannot attest to a build.


def relative_arg(arg, root):
    p = Path(arg)
    if p.is_absolute():
        try:
            p = p.relative_to(root)
        except ValueError:
            return ''
    return p.as_posix()


def identify(argv, names, root):
    """Recognise direct compiler and program checks only. Shell wrappers are opaque."""
    if not argv:
        return None
    program = Path(argv[0]).stem.lower()
    arguments = [relative_arg(arg, root) for arg in argv[1:]]
    if program in COMPILERS and (program != 'zig' or arguments[:1] in (['cc'], ['c++'])) and '-o' in arguments:
        position = arguments.index('-o') + 1
        if position < len(arguments):
            output = arguments[position]
            inputs = [name for name in names if Path(name).suffix.lower() in SOURCE and name in arguments]
            if inputs and output in names and Path(output).suffix.lower() in BINARY:
                return {'kind': 'build', 'output': output, 'inputs': inputs}
    # A bare executable can resolve on PATH. Require an explicit file path.
    if '/' in argv[0] or chr(92) in argv[0]:
        program_file = relative_arg(argv[0], root)
        if program_file in names and Path(program_file).suffix.lower() in BINARY:
            return {'kind': 'run', 'output': program_file}
    if program in {'python','python3','node'} and arguments and arguments[0] in names:
        return {'kind':'script', 'inputs':[arguments[0]]}
    return None


def inspect_delivery(manifest, declared_checks, checks, previously_failed, *, controller_error=False):
    names = set(manifest)
    sources = {n for n in names if Path(n).suffix.lower() in SOURCE}
    binaries = {n for n in names if Path(n).suffix.lower() in BINARY}
    if not (sources or binaries):
        return None
    final = {n: manifest[n]['sha256'] for n in sources | binaries}
    failed = set()
    if controller_error:
        failed.add('项目检查未能执行完毕')
    missing = []
    for key, check in checks.items():
        if check.get('cancelled') or type(check.get('exit_code')) is not int:
            missing.append('检查未完成 · ' + key)
        elif check['exit_code'] != 0:
            failed.add('检查未通过 · ' + key)
    for key in sorted((set(declared_checks) | previously_failed) - checks.keys()):
        missing.append(('曾失败用例尚未复测 · ' if key in previously_failed else '缺少项目检查 · ') + key)
    passed = {k: v for k, v in checks.items() if v.get('exit_code') == 0 and not v.get('cancelled')}
    matched = []
    for name in sorted(binaries):
        built = False
        tested = False
        for record in passed.values():
            proof = record.get('delivery_evidence') or {}
            if proof.get('output') != name:
                continue
            before = proof.get('before')
            after = proof.get('after')
            if before is None or after is None or after.get(name) != final[name]:
                continue
            if proof['kind'] == 'run' and before.get(name) == final[name]:
                tested = True
            units = {n for n in sources if Path(n).suffix.lower() not in {'.h', '.hpp'}}
            if (proof['kind'] == 'build' and before.get(name) != final[name] and units and
                    units.issubset(proof.get('inputs', [])) and
                    all(before.get(n) == after.get(n) == final[n] for n in sources)):
                built = True
        if not built:
            missing.append('缺少与最终源码一致的构建证据 · ' + name)
        if not tested:
            missing.append('缺少该版程序的代表运行 · ' + name)
    if not binaries:
        for key, record in passed.items():
            proof = record.get('delivery_evidence') or {}
            if (proof.get('kind') == 'script' and sources == set(proof.get('inputs', []))
                    and proof.get('before') is not None and proof.get('after') is not None) and all(
                    proof['before'].get(n) == proof['after'].get(n) == final[n] for n in sources):
                matched.append(key)
        if not matched:
            missing.append('代表用例与本版源码的关联待核实')
    for key in sorted(previously_failed & passed.keys()):
        proof = passed[key].get('delivery_evidence') or {}
        if (not proof.get('after') or any(proof['after'].get(n) != value for n,value in final.items())
                or (proof.get('kind') != 'build' and (
                    not proof.get('before') or any(proof['before'].get(n) != value for n,value in final.items())))):
            missing.append('曾失败用例与最终版本的关联待核实 · ' + key)
    return {'state': 'failed' if failed else 'incomplete' if missing else 'passed',
            'issues': sorted(failed) + missing, 'checks': sorted(passed),
            'files': sorted(final), 'sha256': final}


def review(db, task, attempt, manifest):
    if not evidence_files({'writable':manifest}):
        return None
    previous = set()
    # Project check identifiers are immutable within an independent Work spec.
    rows = db.execute("""SELECT DISTINCT json_extract(e.payload,'$.check_id') FROM events e
        WHERE e.task_id=? AND e.attempt_id<>? AND e.kind='check_process_exited'
          AND json_extract(e.payload,'$.exit_code')<>0
          AND coalesce(json_extract(e.payload,'$.cancelled'),0)=0 AND e.at<=?""",
        (task['id'], attempt['id'], attempt['started']))
    previous.update(r[0] for r in rows if isinstance(r[0], str))
    validation = (attempt.get('result') or {}).get('validation') or {}
    checks = dict(validation.get('latest_checks') or {})
    checks.update(native_tests(validation))
    rows = db.execute("""SELECT json_extract(result,'$.validation.native_command_observations')
        FROM attempts WHERE task_id=? AND id<>? AND started<=? AND
        json_type(result,'$.validation.native_command_observations')='array'""",
        (task['id'], attempt['id'], attempt['started']))
    for row in rows:
        for entry in json.loads(row[0]):
            previous.update(key for key, check in native_tests({'native_command_observations':[entry]}).items()
                            if check['exit_code'] != 0)
    return inspect_delivery(manifest, [c['id'] for c in task['spec'].get('checks',[])],
                            checks, previous,
                            controller_error=bool(validation.get('controller_error')))


def native_tests(validation):
    """Only classify standalone test invocations. Shell scripts and prose are opaque."""
    result = {}
    for item in validation.get('native_command_observations') or []:
        command = item.get('command') or ''
        code = item.get('exit_code')
        if not isinstance(command,str) or type(code) is not int:
            continue
        argv = command.split()
        if not argv or not all(re.fullmatch(r'[\w.\\/:=+@-]+', token) for token in argv):
            continue
        program = Path(argv[0]).stem.lower()
        if '--self-test' in argv[1:] or '--selftest' in argv[1:]:
            label = program + ' 自测'
        elif program in {'ctest','pytest'} or (program in {'python','python3'} and argv[1:3] in (['-m','pytest'],['-m','unittest'])):
            label = program + ' 测试'
        else:
            continue
        # Scope to the exact invocation, without rendering private arguments.
        key = label + ' ' + sha256(command.strip().encode()).hexdigest()[:12]
        result[key] = {'exit_code':code}
    return result
