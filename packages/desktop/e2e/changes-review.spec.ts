import { expect, test } from '@playwright/test';
import { linkUi, startHarness, type Harness } from './helpers.js';

let h: Harness;
let unlink: () => void;
test.beforeAll(() => { unlink = linkUi(); });
test.afterAll(() => unlink());
test.afterEach(async ({page}) => { await page.close(); await h?.close(); });

test('review marks survive reopening and clear when a patch changes without changing its counts', async ({page}) => {
  let changed = false;
  h = await startHarness('review', {routes:{
    'POST /v1/git/status': () => ({json:{repository:'/repo',branch:'feature',files:[{path:'a.ts',status:'M',staged:false,additions:1,deletions:1}]}}),
    'POST /v1/diff': () => ({json:{root:'/repo',files:[{path:'a.ts',status:'M',sections:[{kind:'unstaged',patch:`@@ -1 +1 @@\n-old\n+${changed ? 'NEW' : 'new'}\n`}]}]}}),
  }});
  await page.goto(h.url,{waitUntil:'domcontentloaded'});
  await page.locator('.section-pill[data-section="agents"]').click();
  await page.locator('.sb-row',{hasText:'Fix login'}).click();
  await expect(page.locator('.chg-review-bar')).toContainText('0 of 1 reviewed');
  await page.getByRole('button',{name:'Mark file reviewed',exact:true}).click();
  await expect(page.locator('.chg-review-bar')).toContainText('1 of 1 reviewed');
  await page.reload();
  await expect(page.locator('.chg-review-bar')).toContainText('1 of 1 reviewed');
  changed = true;
  await page.evaluate(() => window.dispatchEvent(new CustomEvent('phren:git-changed',{detail:{computer:'This computer',session:'sess-fix-login'}})));
  await expect(page.locator('.chg-review-bar')).toContainText('0 of 1 reviewed');
});

test('notes from both sides of a diff go to the agent in one prompt', async ({page}) => {
  h = await startHarness('diff-notes');
  await page.goto(h.url,{waitUntil:'domcontentloaded'});
  await page.locator('.section-pill[data-section="agents"]').click();
  await page.locator('.sb-row',{hasText:'Fix login'}).click();
  await page.locator('.chg-row',{hasText:'app.ts'}).first().hover();
  await page.locator('.chg-row',{hasText:'app.ts'}).first().getByTitle('Preview diff and add comments').click();
  for (const side of ['old','new']) {
    await page.getByRole('button',{name:new RegExp(`Add comment on src/app.ts:1 \\(${side} side\\)`)}).click();
    const dialog = page.getByRole('dialog',{name:'Comment on diff line'});
    await dialog.getByRole('textbox').fill(`Check the ${side} version.`);
    await dialog.getByRole('button',{name:'Save comment'}).click();
  }
  await page.locator('.chg').getByRole('button',{name:'Send to the agent',exact:true}).click();
  await expect.poll(() => h.hook.calls.filter(c => c.path === '/v1/prompt').length).toBe(1);
  const body = h.hook.calls.find(c => c.path === '/v1/prompt')!.body as {text:string;deliveryId:string;target:{session:string}};
  expect(body.target.session).toBe('sess-fix-login');
  expect(body.deliveryId).toBeTruthy();
  expect(body.text).toContain('Notes on the code:');
  expect(body.text).toContain('`src/app.ts:1 (old side)`');
  expect(body.text).toContain('`src/app.ts:1 (new side)`');
  await expect(page.locator('.chg-notes-tray')).toBeEmpty();
});

test('commit and review drafts survive a reload only in their session and checkout', async ({page}) => {
  h = await startHarness('review-draft', { routes: {
    'POST /v1/git/status': () => ({ json: { repository: '/repo', branch: 'feature', files: [
      { path: 'a.ts', status: 'M', staged: true, additions: 1, deletions: 1 },
    ] } }),
    'POST /v1/diff': () => ({ json: { root: '/repo', files: [
      { path: 'a.ts', status: 'M', sections: [{ kind: 'staged', patch: '@@ -1 +1 @@\n-old\n+new\n' }] },
    ] } }),
    'POST /v1/git/worktrees': () => ({ json: { root: '/repo', worktrees: [{ id: 'wt1', branch: 'worker', path: '/worker' }] } }),
    'POST /v1/git/commit': () => ({ json: { ok: true, short: 'abc' } }),
  } });
  await page.goto(h.url, { waitUntil: 'domcontentloaded' });
  await page.locator('.section-pill[data-section="agents"]').click();
  await page.locator('.sb-row', { hasText: 'Fix login' }).click();
  const commit = page.locator('.chg-msg');
  const openCommit = () => page.locator('.chg-card-go[data-step="commit"]').first().click();
  await openCommit();
  await commit.fill('Keep this commit');
  await commit.press('Escape');
  await page.locator('.chg-row', { hasText: 'a.ts' }).first().hover();
  await page.getByTitle('Preview diff and add comments').first().click();
  const editor = page.getByRole('dialog', { name: 'Comment on diff line' });
  await page.getByRole('button', { name: 'Add comment on a.ts:1 (old side)' }).click();
  await editor.getByRole('textbox').fill('First note');
  await editor.getByRole('button', { name: 'Save comment' }).click();
  await page.getByRole('button', { name: 'Add comment on a.ts:1 (new side)' }).click();
  await editor.getByRole('textbox').fill('Still writing');
  await page.reload();
  await expect(editor.getByRole('textbox')).toHaveValue('Still writing');
  await editor.getByRole('button', { name: 'Save comment' }).click();
  await openCommit();
  await expect(commit).toHaveValue('Keep this commit');
  await commit.press('Escape');
  const tray = page.locator('.chg-notes-tray');
  await expect(tray).toContainText('First note');
  await expect(tray).toContainText('Still writing');
  // A new session in the same pane must not inherit either draft.
  await page.evaluate(async () => {
    const { store } = await import('/shell/store.js' as string);
    const { openChanges } = await import('/changes.js' as string);
    const { computer, child } = store.sessions().find((row: any) => row.child.target?.session === 'sess-fix-login');
    const el = document.createElement('div');
    el.id = 'second';
    document.body.append(el);
    (window as any).secondPane = openChanges(el, { computer, child: { ...child, target: { ...child.target, session: 'second' } } });
  });
  await page.locator('#second .chg-card-go').evaluate(button => (button as HTMLButtonElement).click());
  await expect(page.locator('#second .chg-msg')).toHaveValue('Fix login');
  await expect(page.locator('#second .chg-notes-tray')).toBeEmpty();
  await page.evaluate(() => { (window as any).secondPane.close(); document.getElementById('second')?.remove(); });
  await page.locator("#side .bench-bar .segment", { hasText: "History" }).click();
  await page.locator('.chg [data-view="worktrees"]').click();
  await page.locator('.chg-wt-row').click();
  await openCommit();
  await expect(commit).toHaveValue('Fix login');
  await commit.fill('Worker commit');
  await commit.press('Escape');
  await expect(tray).toBeEmpty();
  await page.reload();
  await openCommit();
  await expect(commit).toHaveValue('Keep this commit');
  await commit.press('Escape');
  await expect(tray).toContainText('First note');
  await tray.getByRole('button', { name: 'Send to the agent' }).click();
  await expect(tray).toBeEmpty();
  await openCommit();
  await page.getByRole('button', { name: 'Commit 1 file' }).click();
  await expect(commit).toHaveCount(0);
  await page.reload();
  await openCommit();
  await expect(commit).toHaveValue('Fix login');
  await commit.press('Escape');
  await expect(tray).toBeEmpty();
  await page.locator("#side .bench-bar .segment", { hasText: "History" }).click();
  await page.locator('.chg [data-view="worktrees"]').click();
  await page.locator('.chg-wt-row').click();
  await openCommit();
  await expect(commit).toHaveValue('Worker commit');
});

test('a new folder nobody staged opens to its files, which can be read and commented on', async ({page}) => {
  const folder = (path: string) => ({path,status:'?',staged:false,directory:true,additions:0,deletions:0,countsComplete:false});
  const file = (path: string) => ({path,status:'?',staged:false,additions:2,deletions:0,countsComplete:true,fingerprint:path});
  const inside: Record<string, object[]> = {fresh:[file('fresh/a.ts'),folder('fresh/deep/')],'fresh/deep':[file('fresh/deep/b.ts')]};
  let gone = false, many = false;
  h = await startHarness('new-folder', {files:{'fresh/a.ts':'one\ntwo\n','fresh/deep/b.ts':'deep\n'}, routes:{
    'POST /v1/git/status': (_req, body) => {
      const under = (body as {untrackedPath?: string}).untrackedPath;
      return {json:{repository:'/repo',branch:'feature',defaultBranch:'main',base:{branch:'main',commits:0,additions:0,deletions:0},...(under === 'fresh/deep' && many ? {totalFiles:731,truncated:true} : {}),files:under ? inside[under] : gone ? [] : [folder('fresh/')]}};
    },
    'POST /v1/diff': () => ({json:{root:'/repo',files:[]}}),
    'POST /v1/git/branch-diff': () => many ? {json:{base:{branch:'main',sha:'a'},branch:'feature',totalFiles:1,additions:0,deletions:0,truncated:true,files:[{...folder('fresh/'),sections:[]}]}} : ({json:{base:{branch:'main',sha:'a'},branch:'feature',totalFiles:1,additions:2,deletions:0,truncated:false,files:[{...file('fresh/a.ts'),sections:[]}]}}),
  }});
  await page.goto(h.url,{waitUntil:'domcontentloaded'});
  await page.locator('.section-pill[data-section="agents"]').click();
  await page.locator('.sb-row',{hasText:'Fix login'}).click();
  const names = page.locator('.chg-row .chg-name');
  await expect(names).toHaveText(['fresh/']);
  await names.first().click();
  await expect(names).toHaveText(['fresh/','a.ts','deep/']);
  await names.nth(2).click();
  await expect(names).toHaveText(['fresh/','a.ts','deep/','b.ts']);
  await names.nth(1).click();
  await expect(page.locator('.chg-diff')).toContainText('two');
  // The open folders and the open file stay through a refresh.
  const refresh = () => page.evaluate(() => window.dispatchEvent(new CustomEvent('phren:git-changed',{detail:{computer:'This computer',session:'sess-fix-login'}})));
  const reads = () => h.hook.calls.filter(c => c.path === '/v1/git/status' && (c.body as {untrackedPath?: string}).untrackedPath === 'fresh/deep').length;
  const before = reads();
  await refresh();
  await expect.poll(reads).toBeGreaterThan(before);
  await expect(names).toHaveText(['fresh/','a.ts','deep/','b.ts']);
  await expect(page.locator('.chg-diff')).toContainText('two');
  await page.getByRole('button',{name:'Add comment on fresh/a.ts:2 (new side)'}).click();
  await page.getByRole('dialog').getByRole('textbox').fill('Say what two is.');
  await page.getByRole('button',{name:'Save comment'}).click();
  await expect(page.locator('.chg-note-card')).toContainText('Say what two is.');
  // Only the folder's own row can stage.
  await expect(page.locator('.chg-row').getByTitle('Stage',{exact:true})).toHaveCount(1);
  await expect(page.getByText('Could not read this file.')).toHaveCount(0);

  // The status cannot see into a new folder, so the whole branch is read again each time.
  await page.locator('.chg-choice').click(); await page.locator('[data-choice="branch"]').click();
  await expect(page.locator('.chg-file')).toContainText('two');
  const branch = () => h.hook.calls.filter(c => c.path === '/v1/git/branch-diff').length, once = branch();
  await page.waitForTimeout(1100);
  await refresh();
  await expect.poll(branch).toBeGreaterThan(once);
  // More new files than one answer holds: the folder is a row that says so, and nothing tries to read it.
  many = true;
  await page.waitForTimeout(1100);
  await refresh();
  const row = page.locator('.chg-file');
  await expect(row).toContainText('fresh/');
  if (await row.getByRole('button',{name:/fresh/}).getAttribute('aria-expanded') !== 'true') await row.getByRole('button',{name:/fresh/}).click();
  await expect(row).toContainText('too many new files to list one by one');
  await expect(row.getByTitle('Open file')).toHaveCount(0);
  await expect(page.getByText('Could not read this file.')).toHaveCount(0);

  await page.locator('.chg-choice').click(); await page.locator('[data-choice="open"]').click();
  await expect(names.first()).toHaveText('fresh/');
  await expect(page.locator('.chg-folder-files')).toContainText(['Showing 1 of 731 entries in this folder.']);
  gone = true;
  await refresh();
  await expect(names).toHaveCount(0);
});
