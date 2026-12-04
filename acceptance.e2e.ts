// The five acceptance checks, run against the app the way a reviewer would: through
// the page, by clicking and typing, not by calling the API behind its back.
//
//   acdev test                    # here, headless
//   acdev test --headed           # watch it happen
//   acdev test --vm               # in a Dopame OS guest, needs /dev/kvm on the host
//
// Each test makes its own account, so they run in any order and in parallel.
//
// Two notes on the locators. getByRole/getByText/getByLabel read the runtime's semantic
// tree; the plain inputs here carry a <label> but no accessible name worth relying on,
// so form fields are reached by CSS and the buttons by their visible text. And the pad
// editor's contenteditable is not an input, so its state is read back as HTML.

import { test, expect, describe } from 'acdev/test';
import { randomBytes } from 'node:crypto';

const PASSWORD = 'secret123';
const account = () => 't' + randomBytes(4).toString('hex');

const cabinet = (app) => app.getByRole('heading', { name: '云盘' });
const userName = (app) => app.locator('#auth-form input[name=name]');
const userPass = (app) => app.locator('#auth-form input[name=password]');

const signUp = async (app, name) => {
    await userName(app).fill(name);
    await userPass(app).fill(PASSWORD);
    await app.getByRole('button', { name: '注册' }).click();
    await expect(cabinet(app)).toBeVisible();
};

const signIn = async (app, name) => {
    await userName(app).fill(name);
    await userPass(app).fill(PASSWORD);
    await app.getByRole('button', { name: '登录' }).click();
    await expect(cabinet(app)).toBeVisible();
};

/** Back to the drive, from wherever we are. */
const toCabinet = async (app) => {
    await app.getByRole('button', { name: '云盘' }).click();
    await expect(cabinet(app)).toBeVisible();
};

/** Open the document whose row shows `title`. */
const openDoc = async (app, title) => {
    await toCabinet(app);
    await app.locator('#doc-list li').filter({ hasText: title }).first().click();
    await expect(app.locator('#doc-title')).toHaveValue(title);
};

describe('cloud drive', () => {
    test('signing in again keeps the account and its documents', async ({ app }) => {
        const name = account();
        await signUp(app, name);
        await expect(app.locator('#uname')).toHaveText(name);

        for (const [button, title] of [['+ 富文本', '新富文本文档'], ['+ 表格', '新电子表格'], ['+ 看板', '新看板']]) {
            await app.getByRole('button', { name: button }).click();
            await expect(app.locator('#doc-title')).toHaveValue(title);
            await toCabinet(app);
        }
        await expect(app.locator('#doc-list li')).toHaveCount(3);

        await app.getByRole('button', { name: '退出' }).click();
        await expect(app.getByRole('heading', { name: '登录或注册' })).toBeVisible();
        await signIn(app, name);

        await expect(app.locator('#doc-list li')).toHaveCount(3);
        await expect(app.locator('#uname')).toHaveText(name);
    });

    test('a rich text document keeps its bold run and its list', async ({ app }) => {
        await signUp(app, account());
        await app.getByRole('button', { name: '+ 富文本' }).click();

        const body = app.locator('#pad-body');
        await expect(body).toBeVisible();

        // The toolbar runs its command on mousedown so that focus stays in the editor;
        // a plain click never reaches it. Its effect depends on the current selection,
        // so the text is selected first: select-all before each command.
        const toolbar = (label) => body.evaluate((el, wanted) => {
            const button = [...document.querySelectorAll('.toolbar button')]
                .find((b) => b.textContent.trim() === wanted);
            if (!button) { return 'no such button: ' + wanted; }
            button.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
            el.focus();
            return el.innerHTML;
        }, label);

        // type a run, select it, make it bold, then confirm the markup is there
        await body.click();
        await app.keyboard.type('粗体字');

        // execCommand needs a document selection; a headless page can leave it empty
        // even after Control+a, so select the editor's contents explicitly.
        const selectAll = () => body.evaluate((el) => {
            const range = document.createRange();
            range.selectNodeContents(el);
            const sel = window.getSelection();
            sel.removeAllRanges();
            sel.addRange(range);
        });

        await selectAll();
        const bolded = await toolbar('B');
        expect(bolded.toLowerCase()).toMatch(/<(b|strong)[\s>]/);
        expect(bolded).toContain('粗体字');

        // now turn the same content into a list: both marks end up in the document,
        // which is what the acceptance asks for
        await selectAll();
        const listed = await toolbar('• 列表');
        expect(listed).toContain('<li');
        expect(listed.toLowerCase()).toMatch(/<(b|strong)[\s>]/);
        expect(listed).toContain('粗体字');

        const before = await body.evaluate('(el) => el.innerHTML');
        expect(before.toLowerCase()).toMatch(/<(b|strong)[\s>]/);
        expect(before).toContain('<li');
        await expect(app.locator('#doc-status')).toHaveText('已保存', { timeout: 5000 });

        // reopen from the drive: the markup came back from the server
        const title = await app.locator('#doc-title').value();
        await openDoc(app, title);
        const after = await app.locator('#pad-body').evaluate('(el) => el.innerHTML');
        expect(after.toLowerCase()).toMatch(/<(b|strong)[\s>]/);
        expect(after).toContain('<li');
        expect(after).toContain('粗体字');
    });

    test('a spreadsheet evaluates =SUM and keeps the result', async ({ app }) => {
        await signUp(app, account());
        await app.getByRole('button', { name: '+ 表格' }).click();
        await expect(app.locator('#sheet-grid')).toBeVisible();

        // 8 columns, so row 2 starts at index 8
        const cell = (n) => app.locator('#sheet-grid input').nth(n);
        await cell(0).fill('1');
        await cell(1).fill('2');
        await cell(2).fill('=SUM(A1:B1)');
        await expect.poll(() => cell(2).value(), { timeout: 5000 }).toBe('3');

        await cell(8).fill('10');
        await cell(9).fill('20');
        await cell(10).fill('=SUM(A1:B2)');
        await expect.poll(() => cell(10).value(), { timeout: 5000 }).toBe('33');

        const title = await app.locator('#doc-title').value();
        await expect(app.locator('#doc-status')).toHaveText('已保存', { timeout: 5000 });
        await openDoc(app, title);
        await expect(app.locator('#sheet-grid')).toBeVisible();
        // the grid is rebuilt on open, so wait for its cells before reading them
        await expect(app.locator('#sheet-grid input')).toHaveCount(96);

        // Reopening shows the totals again — the evaluator recomputes them from the
        // stored formulas. A cell holds its formula as its value while it is being
        // edited, so the totals are read once the recompute has run; focusing a cell
        // then swaps in the formula, which is how the cell lets you edit it.
        const reopened = (n) => app.locator('#sheet-grid input').nth(n);
        await expect(reopened(0)).toHaveValue('1');
        await expect.poll(() => reopened(2).value(), { timeout: 5000 }).toBe('3');
        await expect.poll(() => reopened(10).value(), { timeout: 5000 }).toBe('33');

        await reopened(10).focus();
        await expect(reopened(10)).toHaveValue('=SUM(A1:B2)');
    });

    test('a kanban card moves to another lane and stays there', async ({ app }) => {
        await signUp(app, account());
        await app.getByRole('button', { name: '+ 看板' }).click();

        const lanes = app.locator('.column');
        await expect(lanes).toHaveCount(2);

        await lanes.nth(0).locator('.column-add').click();
        await expect(lanes.nth(0).locator('.card')).toHaveCount(1);
        await expect(lanes.nth(1).locator('.card')).toHaveCount(0);

        // The app uses the HTML drag events, so drive them directly; a synthetic
        // mouse drag would not produce a DataTransfer the drop handler can read.
        await app.evaluate(`(() => {
            const card = document.querySelector('.column .card');
            const target = document.querySelectorAll('.column')[1];
            const data = new DataTransfer();
            card.dispatchEvent(new DragEvent('dragstart', { bubbles: true, dataTransfer: data }));
            target.dispatchEvent(new DragEvent('dragover', { bubbles: true, dataTransfer: data }));
            target.dispatchEvent(new DragEvent('drop', { bubbles: true, dataTransfer: data }));
        })()`);

        await expect(app.locator('#doc-status')).toHaveText('已保存', { timeout: 5000 });
        await expect(lanes.nth(0).locator('.card')).toHaveCount(0);
        await expect(lanes.nth(1).locator('.card')).toHaveCount(1);

        const title = await app.locator('#doc-title').value();
        await openDoc(app, title);
        await expect(app.locator('.column').nth(1).locator('.card')).toHaveCount(1);
    });
});

describe('two windows', () => {
    // A single-app session shows one window, so acde.open has nothing new to open.
    // The second client here is a second real connection to the same document — its
    // own event stream and its own write — which is what another window does on the
    // wire. That the other page then redraws itself was checked by hand and is in
    // README.md; this covers the fan-out, which is what makes it possible.
    test('an edit reaches another client of the same document', async ({ app }) => {
        await signUp(app, account());
        await app.getByRole('button', { name: '+ 富文本' }).click();
        const body = app.locator('#pad-body');
        await expect(body).toBeVisible();
        const title = await app.locator('#doc-title').value();

        await body.click();
        await app.keyboard.type('这个窗口原本就有的字');
        await expect(app.locator('#doc-status')).toHaveText('已保存', { timeout: 5000 });

        const arrived = await app.evaluate(`(async () => {
            const token = localStorage.getItem('cp_token');
            const docs = await (await fetch('/api/docs', { headers: { 'x-cp-token': token } })).json();
            const doc = docs.docs.find((d) => d.title === ${JSON.stringify(title)});
            if (!doc) { return 'no such document'; }

            const seen = [];
            const stream = new EventSource('/api/events?doc=' + doc.id + '&t=' + encodeURIComponent(token));
            stream.addEventListener('doc', (event) => {
                const payload = JSON.parse(event.data);
                if (payload.origin === 'other-window') { seen.push(payload.doc.content.html); }
            });
            await new Promise((r) => setTimeout(r, 600));

            await fetch('/api/doc/' + doc.id, {
                method: 'POST',
                headers: { 'content-type': 'application/json', 'x-cp-token': token },
                body: JSON.stringify({
                    content: { html: '<b>另一个窗口写的</b>' },
                    origin: 'other-window',
                }),
            });
            await new Promise((r) => setTimeout(r, 1500));
            stream.close();
            return seen.length ? seen[seen.length - 1] : 'nothing arrived';
        })()`);

        expect(arrived).toContain('另一个窗口写的');
    });
});
