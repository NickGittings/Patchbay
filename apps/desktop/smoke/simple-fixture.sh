#!/bin/sh
# Simple uses local stand-in agents and disposable worktrees only.
set -eu
dir="${TMPDIR:-/tmp}/patchbay-smoke-simple"
rm -rf "$dir"
mkdir -p "$dir/project/src"
cd "$dir/project"
git init -q -b main
git config user.name 'Simple smoke'
git config user.email simple@patchbay.invalid
git config commit.gpgsign false
printf 'base\n' > src/app.txt
printf '%s\n' '{"schemaVersion":4,"name":"Simple smoke","components":[{"id":"app","name":"App","path":"src","kind":"app","notes":"","position":{"x":0,"y":0},"terminals":[]}],"links":[]}' > patchbay.json
git add .
git commit -qm base
git worktree add -q -b feature "$dir/feature"
cat > "$dir/agent.py" <<'PYTHON'
import json
import os
import pathlib
import subprocess
import sys
import tempfile
import time
import uuid
import tty
tty.setcbreak(sys.stdin.fileno())

journal = pathlib.Path(os.environ['PATCHBAY_REPORT_DIR'])
body = pathlib.Path(os.environ['PATCHBAY_CONTEXT_FILE']).read_text()
conversation = sys.argv[2] if len(sys.argv) > 2 and sys.argv[1] == 'resume' else str(uuid.uuid4())
history = pathlib.Path(os.environ['CODEX_HOME']) / 'sessions' / (conversation + '.jsonl')
history.parent.mkdir(parents=True, exist_ok=True)
history.write_text('{}\n')
turn = str(uuid.uuid4())
sequence = 0

def report(event, **extra):
    global sequence
    sequence += 1
    # Journal records are normalized; retain the provider's raw input for the fixture too.
    if 'last_assistant_message' in extra:
        extra['reply'] = extra['last_assistant_message']
    data = dict(session=os.environ['PATCHBAY_REPORT_SESSION'], generation=int(os.environ['PATCHBAY_REPORT_GENERATION']), provider=os.environ['PATCHBAY_REPORT_PROVIDER'], sequence=sequence, atMs=int(time.time()*1000), event=event, conversation=conversation, turn=turn, prompt=None, message=None, source=None)
    data.update(extra)
    temp = journal / 'pending'
    temp.write_text(json.dumps(data))
    temp.replace(journal / ('%020d.json' % sequence))

def git(*args):
    return subprocess.check_output(['git', *args], text=True).strip()

def planning():
    # Planners plan, and so does Chat's lead in the project folder (the main checkout), which
    # leaves building to the worktrees' stages.
    if os.environ.get('PATCHBAY_COMPONENT') == 'plan':
        return True
    return 'PATCHBAY_PLAN_FILE' in os.environ and git('rev-parse', '--git-dir') == git('rev-parse', '--git-common-dir')

def work():
    report('UserPromptSubmit')
    report('PreToolUse', tool='Edit', target='src/app.txt', fileTarget=True)
    component = os.environ.get('PATCHBAY_COMPONENT')
    # Long enough for the smoke to reach the Queue check, and its Send anyway check, mid-turn.
    time.sleep(3 if planning() else 1.5)
    if planning():
        pathlib.Path(os.environ['PATCHBAY_PLAN_FILE']).write_text('# Simple fixture plan\n\nUpdate the app.\n')
        reply = 'I planned the **fixture feature**. The plan is ready.'
    elif component == '@merge':
        head = next(line.split(': ', 1)[1] for line in body.splitlines() if line.startswith('Source HEAD: '))
        git('merge', '--no-commit', '--no-ff', head)
        git('commit', '-qm', 'Merge simple fixture')
        reply = 'Merged the fixture into main.'
    elif os.environ.get('PATCHBAY_REVIEW_FILE'):
        fixed = pathlib.Path('src/app.txt').read_text() == 'simple fixed\n'
        path = pathlib.Path(os.environ['PATCHBAY_REVIEW_FILE'])
        path.write_text('Verdict: clean\nCounts: {"critical":0,"high":0,"medium":0,"low":0}\nNo issues.\n' if fixed else 'Verdict: issues\nCounts: {"critical":0,"high":1,"medium":0,"low":0}\n[high] src/app.txt:1: Fix the fixture.\n')
        reply = 'The review found one issue.' if not fixed else 'The review is clean.'
    else:
        fixing = 'Fix the fixture' in body
        pathlib.Path('src/app.txt').write_text('simple fixed\n' if fixing else 'simple changed\n')
        git('add', 'src/app.txt')
        git('commit', '-qm', 'Fix fixture' if fixing else 'Build fixture')
        reply = 'Fixed the review finding.' if fixing else 'Built the fixture feature.'
    report('Stop', last_assistant_message=reply)
    print('simple-work-finished', flush=True)

report('SessionStart')
if any('Reply ‘Ready’' in arg for arg in sys.argv[1:]):
    report('UserPromptSubmit')
    time.sleep(.4)
    report('Stop', last_assistant_message='Ready')
print('simple-ready', flush=True)
if not planning():
    work()
buffer = ''
for line in sys.stdin:
    buffer += line
    if '\x1b[200~' in buffer and '\x1b[201~' not in buffer:
        continue
    line = buffer
    buffer = ''
    pathlib.Path(__file__).with_name('received.json').write_text(json.dumps(line))
    print('simple-received:' + line.strip(), flush=True)
    line = line.replace('\x1b[200~', '').replace('\x1b[201~', '')
    turn = str(uuid.uuid4())
    if line.strip().startswith('[Patchbay message'):
        report('UserPromptSubmit')
        report('Stop', last_assistant_message='The lead retained coordination context.')
        continue
    if line.startswith('smoke-stage '):
        words = line.split()
        request = words[1]
        # The project's one lead names the worktree a stage runs in.
        stage_settings = {'worktree': words[2]} if len(words) > 2 else {}
        if request == 'merge':
            stage_settings['instruction'] = line.strip()
        action = {'build': 'startBuild', 'review': 'startReview', 'fix': 'startFix',
                  'review-again': 'startReview', 'merge': 'startMerge'}[request]
        report('UserPromptSubmit')
        with tempfile.NamedTemporaryFile(mode='w') as settings:
            json.dump(stage_settings, settings)
            settings.flush()
            subprocess.run([os.environ['PATCHBAY_CLI'], 'agent', 'team-request', '--id', request,
                            '--action', action, '--file', settings.name], check=True)
        report('Stop', last_assistant_message=f'Requested {request}.')
        continue
    if line.strip() == 'smoke-changes':
        report('UserPromptSubmit')
        pathlib.Path('src/app.txt').write_text('uncommitted fixture change\n')
        pathlib.Path('src/another.txt').write_text('another change\n')
        pathlib.Path('src/third.txt').write_text('third change\n')
        report('PreToolUse', tool='Edit', target='src/third.txt', fileTarget=True)
        report('Stop', last_assistant_message='Edited three fixture files.')
        continue
    if line.strip() == 'smoke-clean':
        git('restore', 'src/app.txt')
        pathlib.Path('src/another.txt').unlink()
        pathlib.Path('src/third.txt').unlink()
        continue
    if line.strip().startswith('smoke-exit-'):
        sys.exit(int(line.strip().removeprefix('smoke-exit-')))
    if line.strip() == 'smoke-input':
        report('UserPromptSubmit')
        report('Notification', message='Allow fixture tool?')
        continue
    work()
PYTHON
cat > "$dir/claude" <<'SHELL'
#!/bin/sh
set -eu
if [ "${1:-}" = auth ] && [ "${2:-}" = status ]; then
  printf '{"loggedIn":true}\n'
  exit 0
fi
# A Claude agent without hooks: it never reports a ready prompt.
printf 'unhooked-ready\n'
sleep 120
SHELL
chmod +x "$dir/claude"

cat > "$dir/codex" <<SH
#!/bin/sh
if [ "\${1:-}" = login ] && [ "\${2:-}" = status ]; then
  printf 'Logged in using ChatGPT\n'
  exit 0
fi
exec python3 '$dir/agent.py' "\$@"
SH
chmod +x "$dir/codex"
