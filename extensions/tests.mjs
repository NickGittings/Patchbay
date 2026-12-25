// Deterministic first-party behavior checks. No Docker daemon, browser, or user storage needed.
import assert from 'node:assert/strict'
import * as docker from './docker/extension.js'
import * as preview from './preview/extension.js'
import * as storyImport from './story-import/extension.js'
import * as github from './github-issues/extension.js'
import * as linear from './linear/extension.js'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
const deferred = () => {
  let resolve
  const promise = new Promise((r) => {
    resolve = r
  })
  return { promise, resolve }
}
function fixture() {
  const commands = new Map(),
    callbacks = new Map(),
    storage = new Map(),
    launches = [],
    opens = []
  let html = '',
    handler
  const component = {
    id: 'web',
    name: 'Web',
    path: 'web folder',
    terminals: [],
  }
  const workspace = { projectId: 'project', taskId: 'task-a' }
  let result = {
    exitCode: 0,
    running: false,
    output: '{"Name":"web-1","State":"running","Health":"healthy"}',
  }
  let sessions = [{ urls: ['http://localhost:3037', 'file:///secret'] }]
  let listeners = 0
  let beforeSet = async () => {}
  const disposable = () => ({ ready: Promise.resolve(), dispose() {} })
  const on = (event, fn) => {
    callbacks.set(event, fn)
    listeners++
    return {
      ready: Promise.resolve(),
      dispose() {
        callbacks.delete(event)
        listeners--
      },
    }
  }
  const pb = {
    workspace: { get: async () => ({ ...workspace }) },
    project: {
      get: async () => ({ components: [component] }),
      onDidChange: (fn) => on('project', fn),
    },
    selection: { component, onDidChangeSelection: (fn) => on('selection', fn) },
    files: {
      read: async (name) => {
        if (!name.endsWith('/compose.yml')) throw new Error('Missing')
        return 'services: {}'
      },
    },
    terminals: {
      run: async (id, command) => {
        launches.push([id, command])
        return result instanceof Promise ? await result : result
      },
    },
    sessions: {
      list: async () => (sessions instanceof Promise ? await sessions : sessions),
    },
    urls: { open: async (url) => opens.push(url) },
    storage: {
      get: async (key) => storage.get(key),
      set: async (key, value) => {
        assert(key.length <= 200)
        await beforeSet(value)
        storage.set(key, value)
      },
    },
    commands: {
      registerCommand: (id, fn) => {
        commands.set(id, fn)
        return disposable()
      },
    },
    badges: { registerProvider: () => disposable() },
    views: {
      registerWebviewView: (_, h) => {
        handler = h
        h.resolve({
          render: async (value) => {
            html = value
          },
        })
        return disposable()
      },
    },
    window: { showMessage: async () => {} },
  }
  return {
    pb,
    commands,
    callbacks,
    storage,
    launches,
    opens,
    workspace,
    component,
    get html() {
      return html
    },
    get handler() {
      return handler
    },
    get listeners() {
      return listeners
    },
    set result(value) {
      result = value
    },
    set sessions(value) {
      sessions = value
    },
    set beforeSet(value) {
      beforeSet = value
    },
  }
}
assert.notEqual(
  docker.composeProjectName({ projectId: 'p', taskId: 'a' }, 'web'),
  docker.composeProjectName({ projectId: 'p', taskId: 'b' }, 'web'),
)
assert.notEqual(
  docker.composeProjectName({ projectId: 'p' }, 'web'),
  docker.composeProjectName({ projectId: 'q' }, 'web'),
)
assert.deepEqual(docker.parseContainers('[]'), [])
assert.equal(docker.parseContainers('{"State":"running"}\n{"State":"exited"}').length, 2)
assert.throws(() => docker.parseContainers('Docker daemon unavailable'))
assert.throws(() => docker.parseContainers('[{}]'))
let f = fixture()
await docker.activate(f.pb)
assert.equal(f.launches.length, 0, 'activation must not start/query Docker')
await f.commands.get('patchbay.docker.refresh')()
assert.equal(f.launches[0][1].id, 'refresh')
assert.match(f.launches[0][1].args.project, /^patchbay-[a-f0-9]+-[a-f0-9]+$/)
assert.equal(f.launches[0][1].args.file, 'compose.yml')
const dockerManifest = JSON.parse(
  readFileSync(new URL('./docker/package.json', import.meta.url), 'utf8'),
)
for (const action of ['refresh', 'up', 'down', 'logs'])
  assert.ok(
    dockerManifest.contributes.terminalCommands.some((c) => c.id === action),
    `docker declares ${action}`,
  )
assert.match(f.html, /healthy/)
f.result = {
  exitCode: 127,
  output: 'docker: command not found',
  running: false,
}
await assert.rejects(f.commands.get('patchbay.docker.refresh')(), /command not found/)
assert.match(f.html, /Stale — last successful refresh/)
assert.match(f.html, /web-1/, 'failed query must retain successful containers')
f.result = { exitCode: 0, output: 'invalid', running: false }
await assert.rejects(f.commands.get('patchbay.docker.refresh')(), /Unexpected token|Docker/)
assert.match(f.html, /web-1/)
const before = f.launches.length
await f.handler.onMessage({
  action: 'down',
  key: JSON.stringify(['another-project', null, 'web']),
})
await new Promise((r) => setTimeout(r, 0))
assert.equal(f.launches.length, before, 'stale view action must not launch Down')
const pending = deferred()
f.result = pending.promise
const running = f.commands.get('patchbay.docker.refresh')()
await new Promise((r) => setTimeout(r, 0))
docker.deactivate()
pending.resolve({ exitCode: 0, output: '[]', running: false })
await running
assert.equal(f.listeners, 0)
assert.equal(preview.storageKey('x'.repeat(3000)).length < 200, true)
assert.throws(() => preview.validateUrl('javascript:alert(1)'))
assert.throws(() => preview.validateUrl('https://u:p@localhost/'))
f = fixture()
await preview.activate(f.pb)
assert.equal(f.launches.length, 0)
await f.commands.get('patchbay.preview.refresh')()
assert.match(f.html, /http:\/\/localhost:3037\//)
assert.doesNotMatch(f.html, /file:\/\/\/secret/)
const key = JSON.stringify(['project', 'task-a', 'web'])
await f.handler.onMessage({
  action: 'save',
  key,
  url: 'https://localhost:4000',
})
assert.equal(f.storage.size, 1)
await f.handler.onMessage({
  action: 'open',
  key,
  url: 'https://localhost:4000/',
})
assert.deepEqual(f.opens, ['https://localhost:4000/'])
f.workspace.taskId = 'task-b'
f.callbacks.get('project')()
await f.handler.onMessage({
  action: 'open',
  key,
  url: 'https://localhost:4000/',
})
assert.equal(f.opens.length, 1)
const delayed = deferred()
f.sessions = delayed.promise
const refresh = f.commands.get('patchbay.preview.refresh')()
await new Promise((r) => setTimeout(r, 0))
f.workspace.taskId = 'task-c'
f.callbacks.get('project')()
delayed.resolve([{ urls: ['http://old-task:3037'] }])
await refresh
assert.doesNotMatch(f.html, /old-task/)
preview.deactivate()
assert.equal(f.listeners, 0)

// Saved preview URLs: changes made together are all kept, and only in the scope they were made in.
{
  const tick = () => new Promise((r) => setTimeout(r, 0))
  const refreshUrls = () => f.commands.get('patchbay.preview.refresh')()
  const send = (action, port, scope = key) =>
    f.handler.onMessage({ action, key: scope, url: `http://localhost:${port}/` })
  const stored = (scope = key) => f.storage.get(preview.storageKey(scope))
  const urls = (...ports) => ports.map((port) => `http://localhost:${port}/`)
  const start = async () => {
    f = fixture()
    await preview.activate(f.pb)
    await refreshUrls()
  }
  /** Hold the next write until the returned function is called. */
  const holdWrite = () => {
    const gate = deferred()
    f.beforeSet = () => gate.promise
    return () => {
      f.beforeSet = async () => {}
      gate.resolve()
    }
  }

  await start()
  let release = holdWrite()
  let sent = [send('save', 4001), send('save', 4002)]
  await tick()
  release()
  await Promise.all(sent)
  assert.deepEqual(stored(), urls(4001, 4002), 'two quick saves are both kept')
  await Promise.all([send('save', 4003), send('remove', 4001)])
  assert.deepEqual(stored(), urls(4002, 4003), 'a quick save and removal both apply')
  await Promise.all([send('remove', 4002), send('remove', 4003)])
  assert.deepEqual(stored(), [], 'two quick removals both apply')
  assert.doesNotMatch(f.html, /localhost:400/)

  f.beforeSet = async (value) => {
    if (value.includes('http://localhost:4004/')) throw new Error('disk full')
  }
  await Promise.all([send('save', 4004), send('save', 4005)])
  assert.deepEqual(stored(), urls(4005), 'a failed write does not block the next')
  assert.match(f.html, /disk full/, 'a later success does not hide the failure')
  f.beforeSet = async () => {}
  await send('save', 4005)
  assert.match(f.html, /Saved URLs updated/)
  await send('save', 'bad port')
  assert.match(f.html, /Invalid URL/)

  // A refresh that starts before a save finishes doesn't bring the older list back.
  release = holdWrite()
  const saving = send('save', 4006)
  await tick()
  const refreshing = refreshUrls()
  await tick()
  release()
  await Promise.all([saving, refreshing])
  assert.match(f.html, /localhost:4006/)
  const slow = deferred()
  f.sessions = slow.promise
  const slowRefresh = refreshUrls()
  await tick()
  await send('save', 4007)
  slow.resolve([])
  await slowRefresh
  assert.match(f.html, /localhost:4007/)
  preview.deactivate()

  const otherTask = JSON.stringify(['project', 'task-b', 'web'])
  const otherComponent = JSON.stringify(['project', 'task-a', 'api'])
  const goTo = (task, component) => {
    f.workspace.taskId = task
    f.pb.selection.component = { ...f.component, id: component }
    f.callbacks.get('selection')()
  }
  for (const [task, component, other] of [
    ['task-b', 'web', otherTask],
    ['task-a', 'api', otherComponent],
  ]) {
    await start()
    release = holdWrite()
    const late = send('save', 4010)
    await tick()
    goTo(task, component)
    await refreshUrls()
    release()
    await late
    await tick()
    assert.deepEqual(stored(), urls(4010), 'a delayed save keeps its original scope')
    assert.equal(stored(other), undefined)
    assert.doesNotMatch(f.html, /localhost:4010/, 'a delayed save never shows elsewhere')
    goTo('task-a', 'web')
    await refreshUrls()
    assert.match(f.html, /localhost:4010/)
    preview.deactivate()
  }

  // Leaving a worktree stops its host, which waits for changes already made.
  await start()
  release = holdWrite()
  void send('save', 4013)
  void send('save', 4014)
  await tick()
  let stopped = false
  const stopping = preview.deactivate().then(() => (stopped = true))
  await tick()
  assert.equal(stopped, false)
  release()
  await stopping
  assert.deepEqual(stored(), urls(4013, 4014), 'stopping keeps changes already made')

  // Back on the same component without a refresh, the panel still says to use Refresh.
  await start()
  release = holdWrite()
  const late = send('save', 4011)
  await tick()
  goTo('task-b', 'web')
  goTo('task-a', 'web')
  release()
  await late
  await tick()
  assert.deepEqual(stored(), urls(4011))
  assert.doesNotMatch(f.html, /localhost:4011/)
  assert.match(f.html, /Use Refresh to load its URLs/)

  // A click that arrives before the selection event belongs to the component it was made on, and
  // the old component's URLs aren't drawn under the new one.
  await refreshUrls()
  f.workspace.taskId = 'task-b'
  await send('save', 4012)
  assert.deepEqual(stored(), urls(4011, 4012))
  assert.equal(stored(otherTask), undefined)
  f.handler.resolve({ render: async (html) => (f.redrawn = html) })
  await tick()
  assert.doesNotMatch(f.redrawn, /localhost:4011/)

  // A failed refresh keeps its own message.
  f.workspace.taskId = 'task-a'
  f.handler.resolve({ render: async (html) => (f.redrawn = html) })
  const failure = Promise.reject(new Error('service down'))
  failure.catch(() => {})
  f.sessions = failure
  await f.handler.onMessage({ action: 'refresh', key })
  assert.match(f.redrawn, /Refresh failed: Error: service down/)
  preview.deactivate()
  console.log('PASS preview URLs: queued changes, failed writes, refresh overlap, scope changes')
}
console.log(
  'PASS first-party extensions: scoped Compose commands, failure/stale retention, no auto-start, URL validation/storage, stale actions/results, disposal',
)

// Story import: the board's hierarchy rules, Jira-style CSV and Markdown outlines.
{
  const fixture = (name) =>
    readFileSync(
      new URL(`./story-import/fixture/${name}`, import.meta.url),
      "utf8",
    );
  const csv = storyImport.parseFile(
    "jira-export.csv",
    fixture("jira-export.csv"),
  );
  const byId = (items, id) => items.find((i) => i.externalId === id);
  assert.equal(byId(csv, "SHOP-1").kind, "epic");
  // A story directly under an epic goes under a feature named after it.
  assert.equal(byId(csv, "SHOP-2").parent, "SHOP-1/feature");
  assert.equal(byId(csv, "SHOP-1/feature").parent, "SHOP-1");
  assert.deepEqual(byId(csv, "SHOP-2").acceptance, [
    "A declined card shows the provider's message",
    "Successful payment empties the cart",
  ]);
  assert.equal(
    byId(csv, "SHOP-2").description,
    "Card payments, through the existing provider.",
  );
  assert.equal(byId(csv, "SHOP-3").kind, "story");
  assert.equal(byId(csv, "SHOP-3").title, 'Totals round "wrong"');
  const md = storyImport.parseFile("backlog.md", fixture("backlog.md"));
  assert.deepEqual(
    md.map((i) => [i.kind, i.externalId, i.parent]),
    [
      ["epic", "md:checkout", null],
      ["feature", "md:checkout/payments", "md:checkout"],
      ["story", "md:checkout/payments/pay-by-card", "md:checkout/payments"],
      [
        "story",
        "md:checkout/payments/pay-with-saved-card",
        "md:checkout/payments",
      ],
      ["feature", "md:checkout/receipts", "md:checkout"],
      ["story", "md:checkout/receipts/email-a-receipt", "md:checkout/receipts"],
    ],
  );
  assert.equal(
    md[2].description,
    "Card payments through the existing provider.",
  );
  assert.equal(md[2].acceptance.length, 2);
  const json = storyImport.parseFile(
    "items.json",
    JSON.stringify({
      items: [
        {
          title: "Loose feature",
          kind: "feature",
          children: [{ title: "Child", url: "javascript:x" }],
        },
      ],
    }),
  );
  assert.equal(
    json.find((i) => i.title === "Loose feature").parent,
    "file:epic",
  );
  assert.equal(json.find((i) => i.title === "Child").url, null);
  assert.throws(() => storyImport.parseFile("notes.txt", "x"));
  assert.throws(() => storyImport.parseCsv("Name\n".replace("Name", "Nope")));
  // Re-importing the same file produces the same ids.
  assert.deepEqual(
    storyImport.parseFile("backlog.md", fixture("backlog.md")),
    md,
  );

  const upserts = [];
  let run;
  await storyImport.activate({
    files: {
      pick: async () => ({ name: "backlog.md", text: fixture("backlog.md") }),
    },
    stories: {
      upsert: async (items) => (
        upserts.push(items),
        { created: items.length, updated: 0, unchanged: 0 }
      ),
    },
    window: { showMessage: async () => {} },
    commands: {
      registerCommand: (id, fn) => {
        assert.equal(id, "patchbay.story-import.import");
        run = fn;
        return { ready: Promise.resolve(), dispose() {} };
      },
    },
  });
  assert.equal((await run()).created, md.length);
  assert.deepEqual(upserts[0], md);
  storyImport.deactivate();
}

// GitHub Issues: mapping, pagination and authenticated requests through the broker.
{
  assert.equal(
    github.parseRepo("https://github.com/acme/shop.git"),
    "acme/shop",
  );
  assert.throws(() => github.parseRepo("acme"));
  assert.equal(github.apiBase(""), "https://api.github.com");
  assert.equal(
    github.apiBase("https://ghe.corp/api/v3/"),
    "https://ghe.corp/api/v3",
  );
  assert.throws(() => github.apiBase("http://ghe.corp/api/v3"));
  const items = github.toItems("acme/shop", [
    {
      number: 1,
      title: "Pay",
      body: "Text\n- [ ] Works\n- [x] Done",
      html_url: "https://github.com/acme/shop/issues/1",
      milestone: {
        number: 3,
        title: "v1",
        html_url: "https://github.com/acme/shop/milestone/3",
      },
    },
    { number: 2, title: "PR", pull_request: {} },
    { number: 4, title: "Loose", body: null },
  ]);
  assert.deepEqual(
    items.map((i) => [i.kind, i.externalId, i.parent ?? null]),
    [
      ["epic", "acme/shop", null],
      ["feature", "acme/shop/milestone/3", "acme/shop"],
      ["story", "acme/shop#1", "acme/shop/milestone/3"],
      ["story", "acme/shop#4", null],
    ],
  );
  assert.deepEqual(items[2].acceptance, ["Works", "Done"]);
  const requests = [];
  const http = {
    fetch: async (request) => {
      requests.push(request);
      return requests.length === 1
        ? {
            status: 200,
            headers: [
              [
                "link",
                '<https://api.github.com/repos/acme/shop/issues?page=2>; rel="next"',
              ],
            ],
            body: '[{"number":1,"title":"A"}]',
          }
        : { status: 200, headers: [], body: '[{"number":2,"title":"B"}]' };
    },
  };
  const issues = await github.fetchIssues(
    http,
    { repo: "acme/shop", labels: "ready" },
    true,
  );
  assert.equal(issues.length, 2);
  assert.match(
    requests[0].url,
    /^https:\/\/api\.github\.com\/repos\/acme\/shop\/issues\?state=open&per_page=100&labels=ready$/,
  );
  assert.deepEqual(requests[0].auth, { secret: "token", scheme: "bearer" });
  assert.equal(
    requests[1].url,
    "https://api.github.com/repos/acme/shop/issues?page=2",
  );
  await assert.rejects(
    github.fetchIssues(
      { fetch: async () => ({ status: 404, headers: [], body: "" }) },
      { repo: "a/b" },
      false,
    ),
    /wasn't found/,
  );
}

// Linear: initiative → epic, project → feature, cursor pagination, GraphQL errors.
{
  assert.equal(linear.parseTeam(" eng "), "ENG");
  assert.throws(() => linear.parseTeam("not a key"));
  const items = linear.toItems("ENG", [
    {
      id: "i1",
      identifier: "ENG-1",
      title: "Pay",
      description: "- [ ] Works",
      url: "https://linear.app/x/issue/ENG-1",
      project: {
        id: "p1",
        name: "Checkout",
        url: "https://linear.app/x/project/p1",
        initiatives: {
          nodes: [
            {
              id: "n1",
              name: "Revenue",
              url: "https://linear.app/x/initiative/n1",
            },
          ],
        },
      },
    },
    {
      id: "i2",
      identifier: "ENG-2",
      title: "Docs",
      project: { id: "p2", name: "Site", initiatives: { nodes: [] } },
    },
    { id: "i3", identifier: "ENG-3", title: "Loose", project: null },
  ]);
  assert.deepEqual(
    items.map((i) => [i.kind, i.externalId, i.parent ?? null]),
    [
      ["epic", "initiative:n1", null],
      ["epic", "team:ENG", null],
      ["feature", "project:p1", "initiative:n1"],
      ["feature", "project:p2", "team:ENG"],
      ["story", "ENG-1", "project:p1"],
      ["story", "ENG-2", "project:p2"],
      ["story", "ENG-3", null],
    ],
  );
  const bodies = [];
  const pages = [
    {
      data: {
        issues: {
          nodes: [{ id: "a" }],
          pageInfo: { hasNextPage: true, endCursor: "c1" },
        },
      },
    },
    {
      data: {
        issues: {
          nodes: [{ id: "b" }],
          pageInfo: { hasNextPage: false, endCursor: null },
        },
      },
    },
  ];
  const http = {
    fetch: async (request) => {
      assert.equal(request.method, "POST");
      assert.deepEqual(request.auth, { secret: "apiKey", scheme: "raw" });
      bodies.push(JSON.parse(request.body));
      return {
        status: 200,
        headers: [],
        body: JSON.stringify(pages[bodies.length - 1]),
      };
    },
  };
  assert.equal((await linear.fetchIssues(http, "ENG", false)).length, 2);
  assert.equal(bodies[1].variables.after, "c1");
  assert.deepEqual(bodies[0].variables.closed, [
    "completed",
    "canceled",
    "duplicate",
  ]);
  await assert.rejects(
    linear.fetchIssues(
      {
        fetch: async () => ({
          status: 200,
          headers: [],
          body: '{"errors":[{"message":"Bad team"}]}',
        }),
      },
      "ENG",
      true,
    ),
    /Bad team/,
  );
}
console.log(
  "PASS integrations: story file import, GitHub Issues and Linear mapping and pagination",
);

// Text limits apply to every tracker kind and count UTF-8 bytes.
{
  const title = '界🙂'.repeat(200)
  const description = '- [ ] ' + '🙂'.repeat(18000)
  const batches = [
    github.toItems('acme/shop', [
      { number: 1, title, body: description, milestone: { number: 1, title, description } },
    ]),
    linear.toItems('ENG', [
      {
        identifier: 'ENG-1', title, description,
        project: { id: 'p1', name: title, description, initiatives: { nodes: [
          { id: 'n1', name: title, description },
        ] } },
      },
    ]),
  ]
  for (const items of batches) {
    for (const item of items) {
      for (const [value, limit] of [
        [item.title, 500], [item.description, 64 * 1024],
        ...(item.acceptance ?? []).map((criterion) => [criterion, 2000]),
      ]) {
        assert(Buffer.byteLength(value) <= limit, `${item.kind} exceeds ${limit} UTF-8 bytes`)
        assert(!value.includes('�') && value.isWellFormed(), 'truncation preserves Unicode')
      }
    }
    assert.equal(items.at(-1).acceptance.length, 1)
  }
}

// Generated IDs remain distinct and the repaired hierarchy resolves within the batch.
{
  for (const [name, input] of [
    ['items.md', '# 商店\n## 支払い\n### 確認\n### 返金\n### 確認\n## 請求\n### 確認'],
    ['items.json', JSON.stringify([{ title: '商店', kind: 'epic', children: [
      { title: '支払い', kind: 'feature', children: [{ title: '確認' }, { title: '確認' }] },
      { title: '請求', kind: 'feature', children: [{ title: '返金' }] },
    ] }])],
  ]) {
    const items = storyImport.parseFile(name, input)
    assert.equal(new Set(items.map((item) => item.externalId)).size, items.length, name)
    assert.deepEqual(storyImport.parseFile(name, input), items)
    const byId = new Map(items.map((item) => [item.externalId, item]))
    assert(items.filter((item) => item.kind === 'story').every((item) => byId.get(item.parent)?.kind === 'feature'))
  }

  const header = 'Issue Key,Issue Id,Issue Type,Summary,Parent\n'
  const rows = 'X-1,100,Epic,Epic,\nX-2,200,Initiative,Initiative,\nX-3,300,Feature,Known,100\nX-4,400,Feature,Wrong kind,200\nX-5,500,Feature,Missing,999'
  const items = storyImport.parseFile('items.csv', header + rows)
  const find = (id) => items.find((item) => item.externalId === id)
  assert.equal(find('X-3').parent, 'X-1')
  assert.equal(find(find('X-4').parent).kind, 'epic')
  assert.equal(find('X-4').parent, find('X-5').parent)

  const noId = 'Title,Kind,Parent\n'
  const before = storyImport.parseFile('items.csv', noId + '確認,Story,\n返金,Story,\n確認,Story,')
  const after = storyImport.parseFile('items.csv', noId + '追加,Story,\n確認,Story,\n返金,Story,\n確認,Story,')
  assert.equal(new Set(before.map((item) => item.externalId)).size, before.length)
  assert.deepEqual(after.slice(1), before)
}

// The extension frame sends one request even for a batch above the old 500-item split.
{
  const source = readFileSync(new URL('../apps/desktop/src/extensions/bootstrap.js', import.meta.url), 'utf8')
  const calls = []
  const window = {}
  let receive
  const parent = {
    postMessage(message) {
      calls.push(message)
      queueMicrotask(() => receive({
        source: parent,
        data: { patchbay: 1, reply: message.id, error: 'Invalid last item' },
      }))
    },
  }
  runInNewContext(source, {
    window, parent, setTimeout, clearTimeout,
    addEventListener: (name, listener) => {
      assert.equal(name, 'message')
      receive = listener
    },
  })
  const items = Array.from({ length: 502 }, (_, i) => ({ externalId: String(i), kind: 'story' }))
  await assert.rejects(window.patchbay.stories.upsert(items), /Invalid last item/)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].method, 'stories.upsert')
  assert.equal(calls[0].args[0], items)
}

// Writing status back: only this extension's imported issues, PATCH for GitHub, GraphQL for Linear.
{
  assert.deepEqual(github.issueUpdate({ from: 'reviewing', to: 'done' }), {
    state: 'closed',
    state_reason: 'completed',
  })
  assert.deepEqual(github.issueUpdate({ from: 'done', to: 'planned' }), { state: 'open' })
  assert.equal(github.issueUpdate({ from: 'planned', to: 'building' }), null)
  const sent = []
  const http = {
    fetch: async (request) => {
      sent.push(request)
      return { status: request.url.endsWith('/7') ? 403 : 200, body: '{}', headers: [] }
    },
  }
  const stories = [
    { id: 'a', source: { extension: 'patchbay.github-issues', externalId: 'acme/app#5' } },
    { id: 'b', source: { extension: 'acme.other', externalId: 'acme/app#6' } },
    { id: 'c', source: null },
    { id: 'd', source: { extension: 'patchbay.github-issues', externalId: 'acme/app#7' } },
  ]
  const failed = await github.syncBack(http, { api: '' }, stories, [
    { id: 'a', field: 'status', from: 'merging', to: 'done' },
    { id: 'b', field: 'status', from: 'merging', to: 'done' },
    { id: 'c', field: 'status', from: 'merging', to: 'done' },
    { id: 'd', field: 'status', from: 'done', to: 'planned' },
  ])
  assert.equal(sent.length, 2)
  assert.equal(sent[0].method, 'PATCH')
  assert.equal(sent[0].url, 'https://api.github.com/repos/acme/app/issues/5')
  assert.deepEqual(JSON.parse(sent[0].body), { state: 'closed', state_reason: 'completed' })
  assert.deepEqual(sent[0].auth, { secret: 'token', scheme: 'bearer' })
  assert.equal(failed.length, 1)
  assert.match(failed[0], /acme\/app#7: the token can't write/)

  assert.equal(linear.stateTypeFor({ from: 'planned', to: 'building' }), 'started')
  assert.equal(linear.stateTypeFor({ from: 'building', to: 'reviewing' }), null)
  assert.equal(linear.stateTypeFor({ from: 'merging', to: 'done' }), 'completed')
  assert.equal(linear.stateTypeFor({ from: 'done', to: 'backlog' }), 'unstarted')
  const calls = []
  const linearHttp = {
    fetch: async (request) => {
      const { query, variables } = JSON.parse(request.body)
      calls.push(variables)
      const data = query.includes('workflowStates')
        ? {
            workflowStates: {
              nodes: [
                { id: 's2', type: 'started', position: 2 },
                { id: 's1', type: 'started', position: 1 },
                { id: 'c1', type: 'completed', position: 1 },
              ],
            },
          }
        : { issueUpdate: { success: true } }
      return { status: 200, body: JSON.stringify({ data }), headers: [] }
    },
  }
  const board = [
    { id: 'x', source: { extension: 'patchbay.linear', externalId: 'ENG-12' } },
    { id: 'other', source: { extension: 'patchbay.linear', externalId: 'OPS-9' } },
    { id: 'p', source: { extension: 'patchbay.linear', externalId: 'project:abc' } },
  ]
  const linearFailed = await linear.syncBack(linearHttp, 'ENG', board, [
    { id: 'x', field: 'status', from: 'planned', to: 'building' },
    { id: 'other', field: 'status', from: 'planned', to: 'building' },
    { id: 'p', field: 'status', from: 'planned', to: 'building' },
  ])
  assert.deepEqual(linearFailed, [])
  assert.deepEqual(calls, [{ team: 'ENG' }, { id: 'ENG-12', state: 's1' }])
  assert.deepEqual(await linear.syncBack(linearHttp, 'ENG', board, []), [])
  assert.equal(
    github.pendingUpdates(
      [{ id: 'local', source: null }],
      [{ id: 'local', field: 'status', from: 'planned', to: 'done' }],
    ).length,
    0,
  )
  console.log('PASS tracker write-back: status maps, scoping and requests')
}

// Awaited event calls in bootstrap.js wait for async auto.onDidChange listeners before replying.
{
  const source = readFileSync(
    new URL('../apps/desktop/src/extensions/bootstrap.js', import.meta.url),
    'utf8',
  )
  const replies = []
  const window = {}
  let receive
  const parent = {
    postMessage(message) {
      replies.push(message)
    },
  }
  runInNewContext(source, {
    window,
    parent,
    setTimeout,
    clearTimeout,
    addEventListener: (name, listener) => {
      assert.equal(name, 'message')
      receive = listener
    },
  })
  let finished = false
  window.patchbay.auto.onDidChange(async (change) => {
    await new Promise((resolve) => setTimeout(resolve, 10))
    finished = change.stage === 'done'
  })
  await receive({
    source: parent,
    data: { patchbay: 1, method: 'call', id: 99, target: 'event', key: 'auto', args: [{ stage: 'done' }] },
  })
  assert.equal(finished, true)
  assert.equal(replies.length, 1)
  assert.equal(replies[0].reply, 99)
  assert.equal(replies[0].result, null)
  console.log('PASS bootstrap: awaited auto event waits for async listener')
}
