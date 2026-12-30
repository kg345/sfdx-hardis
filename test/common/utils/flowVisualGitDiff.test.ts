import { expect } from 'chai';
import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { generateFlowVisualGitDiff } from '../../../src/common/utils/mermaidUtils.js';

const FLOW_FILE = 'My_Flow.flow-meta.xml';

function flow(elements: string, firstElement: string, object = 'Account'): string {
    return `<?xml version="1.0" encoding="UTF-8"?>
<Flow xmlns="http://soap.sforce.com/2006/04/metadata">
${elements}
    <label>My Flow</label>
    <processType>AutoLaunchedFlow</processType>
    <start>
        <connector>
            <targetReference>${firstElement}</targetReference>
        </connector>
        <object>${object}</object>
        <triggerType>${object === 'Account' ? 'RecordAfterSave' : 'RecordBeforeSave'}</triggerType>
    </start>
    <status>Active</status>
</Flow>
`;
}

function element(type: string, name: string, label: string, content = ''): string {
    return `    <${type}>
        <name>${name}</name>
        <label>${label}</label>
${content}
    </${type}>`;
}

describe('Flow visual git diff', () => {
    const initialCwd = process.cwd();
    let repoDir: string;

    const git = (...args: string[]) => execFileSync('git', args, { cwd: repoDir }).toString().trim();

    async function diffLines(flowBefore: string, flowAfter: string): Promise<string[]> {
        const commits = [flowBefore, flowAfter].map((flowXml) => {
            fs.writeFileSync(path.join(repoDir, FLOW_FILE), flowXml);
            git('add', '.');
            git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--quiet', '-m', 'Update the flow');
            return git('rev-parse', 'HEAD');
        });
        const result = await generateFlowVisualGitDiff(FLOW_FILE, commits[0], commits[1], { mermaidMd: false, svgMd: false, pngMd: false, debug: false });
        return fs.readFileSync(result.outputDiffMdFile, 'utf8').split('\n');
    }

    beforeEach(() => {
        repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-visual-git-diff-'));
        git('init', '--quiet');
        process.chdir(repoDir);
    });

    afterEach(() => {
        process.chdir(initialCwd);
        fs.rmSync(repoDir, { recursive: true, force: true });
    });

    it('Should show an element with a new label once, as changed', async () => {
        const lines = await diffLines(
            flow(element('actionCalls', 'Notify', 'Notify the owner'), 'Notify'),
            flow(element('actionCalls', 'Notify', 'Notify the team'), 'Notify'),
        );
        expect(lines.filter((line) => line.startsWith('Notify('))).to.deep.equal(['Notify("<b>⚡ <em></em><br/>Notify the team</b>"):::actionCallsChanged']);
        expect(lines.filter((line) => line.startsWith('click Notify '))).to.have.lengthOf(1);
    });

    it('Should show an element with a new type once, as changed', async () => {
        const lines = await diffLines(
            flow(element('actionCalls', 'Notify', 'Notify'), 'Notify'),
            flow(element('subflows', 'Notify', 'Notify'), 'Notify'),
        );
        expect(lines.filter((line) => /^Notify[[({]/.test(line))).to.deep.equal(['Notify[["<b>🔗 <em>Subflow</em><br/>Notify</b>"]]:::subflowsChanged']);
    });

    it('Should show the start with another object once, as changed', async () => {
        const elements = element('actionCalls', 'Notify', 'Notify');
        const lines = await diffLines(flow(elements, 'Notify'), flow(elements, 'Notify', 'Case'));
        const startLines = lines.filter((line) => line.startsWith('START(['));
        expect(startLines).to.have.lengthOf(1);
        expect(startLines[0]).to.match(/^START\(\["<b>.*Record Before Save.*<\/b>"\]\):::startClassChanged$/);
    });

    it('Should keep one element removed and another one added when the API name changes', async () => {
        const lines = await diffLines(
            flow(element('actionCalls', 'Notify', 'Notify'), 'Notify'),
            flow(element('actionCalls', 'Notify_Team', 'Notify'), 'Notify_Team'),
        );
        expect(lines).to.include('Notify("<i>⚡ <em></em><br/>Notify</i>"):::actionCallsRemoved');
        expect(lines).to.include('Notify_Team("<b>⚡ <em></em><br/>Notify</b>"):::actionCallsAdded');
    });

    it('Should color the added, removed and changed Wait elements and orchestration stages', async () => {
        const lines = await diffLines(
            flow([element('orchestratedStages', 'Stage_1', 'Stage 1'), element('waits', 'Wait_1', 'Wait 1')].join('\n'), 'Wait_1'),
            flow([element('orchestratedStages', 'Stage_1', 'First stage'), element('waits', 'Wait_2', 'Wait 2')].join('\n'), 'Wait_2'),
        );
        expect(lines.filter((line) => /^(Stage|Wait)_\d[[({]/.test(line)).map((line) => line.split(':::')[1])).to.deep.equal(['orchestratedStagesChanged', 'waitsRemoved', 'waitsAdded']);
        for (const className of ['orchestratedStagesChanged', 'waitsRemoved', 'waitsAdded']) {
            expect(lines.some((line) => line.startsWith(`classDef ${className} `)), `No color for ${className}`).to.equal(true);
        }
    });

    it('Should not declare the colors of Wait elements and stages in a flow without them', async () => {
        const lines = await diffLines(
            flow(element('actionCalls', 'Notify', 'Notify'), 'Notify'),
            flow(element('actionCalls', 'Notify', 'Notify again'), 'Notify'),
        );
        expect(lines.filter((line) => /^classDef (waits|orchestratedStages)/.test(line))).to.deep.equal([]);
    });
});
