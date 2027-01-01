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
