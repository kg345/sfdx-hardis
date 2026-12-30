import { expect } from 'chai';
import { parseFlow } from '../../../src/common/utils/flowVisualiser/flowParser.js';

describe('Flow Parser - Mermaid Label Sanitization', () => {

    it('Should sanitize flow labels with double quotes for Mermaid syntax', async () => {
        const flowXml = `<?xml version="1.0" encoding="UTF-8"?>
<Flow xmlns="http://soap.sforce.com/2006/04/metadata">
    <actionCalls>
        <description>Sends email notification</description>
        <name>test_action</name>
        <label>Send &quot;Duplicate Request&quot; email</label>
        <connector>
            <targetReference>END</targetReference>
        </connector>
    </actionCalls>
    <start>
        <connector>
            <targetReference>test_action</targetReference>
        </connector>
    </start>
    <label>Test Flow with Quotes</label>
    <processType>Flow</processType>
    <status>Active</status>
</Flow>`;

        const result = await parseFlow(flowXml, 'mermaid');

        // Extract the Mermaid diagram section
        const mermaidMatch = result.uml.match(/```mermaid\n([\s\S]*?)\n```/);
        if (!mermaidMatch) {
            throw new Error('Mermaid diagram block not found');
        }
        const mermaidDiagram = mermaidMatch[1];

        // Within the Mermaid diagram, quotes should be sanitized
        // The node definition line should have sanitized quotes
        expect(mermaidDiagram).to.include('Send #quot;Duplicate Request#quot; email');
    });

    it('Should sanitize decision labels with quotes', async () => {
        const flowXml = `<?xml version="1.0" encoding="UTF-8"?>
<Flow xmlns="http://soap.sforce.com/2006/04/metadata">
    <decisions>
        <name>Check_Status</name>
        <label>Check &quot;Active&quot; Status</label>
        <rules>
            <name>Is_Active</name>
            <label>Status is &quot;Active&quot;</label>
            <connector>
                <targetReference>Action1</targetReference>
            </connector>
        </rules>
        <defaultConnector>
            <targetReference>Action2</targetReference>
        </defaultConnector>
        <defaultConnectorLabel>Not &quot;Active&quot;</defaultConnectorLabel>
    </decisions>
    <actionCalls>
        <name>Action1</name>
        <label>Action 1</label>
    </actionCalls>
    <actionCalls>
        <name>Action2</name>
        <label>Action 2</label>
    </actionCalls>
    <start>
        <connector>
            <targetReference>Check_Status</targetReference>
        </connector>
    </start>
    <label>Test Flow with Decision</label>
    <processType>Flow</processType>
    <status>Active</status>
</Flow>`;

        const result = await parseFlow(flowXml, 'mermaid');

        // Check that decision rule labels are sanitized
        expect(result.uml).to.include('Status is #quot;Active#quot;');
        // Check that default connector labels are sanitized
        expect(result.uml).to.include('Not #quot;Active#quot;');
        // Check that decision node labels are sanitized
        expect(result.uml).to.include('Check #quot;Active#quot; Status');
    });

    it('Should handle boolean labels parsed from Flow XML', async () => {
        const flowXml = `<?xml version="1.0" encoding="UTF-8"?>
<Flow xmlns="http://soap.sforce.com/2006/04/metadata">
    <assignments>
        <name>Set_Flag</name>
        <label>false</label>
        <assignmentItems>
            <assignToReference>flag</assignToReference>
            <operator>Assign</operator>
            <value>
                <booleanValue>false</booleanValue>
            </value>
        </assignmentItems>
    </assignments>
    <start>
        <connector>
            <targetReference>Set_Flag</targetReference>
        </connector>
    </start>
    <label>Boolean Label Flow</label>
    <processType>AutoLaunchedFlow</processType>
    <status>Active</status>
</Flow>`;

        const result = await parseFlow(flowXml, 'mermaid');

        expect(result.uml).to.include('<br/>false');
    });

    it('Should sanitize flow labels with single quotes', async () => {
        const flowXml = `<?xml version="1.0" encoding="UTF-8"?>
<Flow xmlns="http://soap.sforce.com/2006/04/metadata">
    <actionCalls>
        <name>test_action</name>
        <label>Don't skip this step</label>
        <connector>
            <targetReference>END</targetReference>
        </connector>
    </actionCalls>
    <start>
        <connector>
            <targetReference>test_action</targetReference>
        </connector>
    </start>
    <label>Test Flow</label>
    <processType>Flow</processType>
    <status>Active</status>
</Flow>`;

        const result = await parseFlow(flowXml, 'mermaid');

        expect(result.uml).to.include('Don#39;t skip this step');
    });

    it('Should sanitize flow labels with pipes and brackets', async () => {
        const flowXml = `<?xml version="1.0" encoding="UTF-8"?>
<Flow xmlns="http://soap.sforce.com/2006/04/metadata">
    <actionCalls>
        <name>test_action</name>
        <label>Process [Item] | Update {Record}</label>
        <connector>
            <targetReference>END</targetReference>
        </connector>
    </actionCalls>
    <start>
        <connector>
            <targetReference>test_action</targetReference>
        </connector>
    </start>
    <label>Test Flow</label>
    <processType>Flow</processType>
    <status>Active</status>
</Flow>`;

        const result = await parseFlow(flowXml, 'mermaid');

        expect(result.uml).to.include('Process #91;Item#93; #124; Update #123;Record#125;');
    });

    it('Should handle scheduled paths with quotes in labels', async () => {
        const flowXml = `<?xml version="1.0" encoding="UTF-8"?>
<Flow xmlns="http://soap.sforce.com/2006/04/metadata">
    <actionCalls>
        <name>test_action</name>
        <label>Test Action</label>
    </actionCalls>
    <start>
        <scheduledPaths>
            <name>Daily_Run</name>
            <label>Run "Daily" Schedule</label>
            <connector>
                <targetReference>test_action</targetReference>
            </connector>
        </scheduledPaths>
        <triggerType>Scheduled</triggerType>
    </start>
    <label>Test Scheduled Flow</label>
    <processType>AutoLaunchedFlow</processType>
    <status>Active</status>
</Flow>`;

        const result = await parseFlow(flowXml, 'mermaid');

        expect(result.uml).to.include('Run #quot;Daily#quot; Schedule');
    });

    it('Should handle empty or undefined labels gracefully', async () => {
        const flowXml = `<?xml version="1.0" encoding="UTF-8"?>
<Flow xmlns="http://soap.sforce.com/2006/04/metadata">
    <actionCalls>
        <name>test_action</name>
        <connector>
            <targetReference>END</targetReference>
        </connector>
    </actionCalls>
    <start>
        <connector>
            <targetReference>test_action</targetReference>
        </connector>
    </start>
    <label>Test Flow</label>
    <processType>Flow</processType>
    <status>Active</status>
</Flow>`;

        const result = await parseFlow(flowXml, 'mermaid');

        // Should not throw an error and should generate valid Mermaid
        expect(result.uml).to.be.a('string');
        expect(result.uml.length).to.be.greaterThan(0);
    });

});

describe('Flow Parser - Names and labels that look like Mermaid code', () => {
    const flowWithAction = (name: string, label: string) => `<?xml version="1.0" encoding="UTF-8"?>
<Flow xmlns="http://soap.sforce.com/2006/04/metadata">
    <actionCalls>
        <name>First</name>
        <label>First</label>
        <connector>
            <targetReference>${name}</targetReference>
        </connector>
    </actionCalls>
    <actionCalls>
        <name>${name}</name>
        <label>${label}</label>
    </actionCalls>
    <start>
        <connector>
            <targetReference>${name}</targetReference>
        </connector>
    </start>
    <label>My Flow</label>
    <processType>AutoLaunchedFlow</processType>
    <status>Active</status>
</Flow>`;

    it('Should draw an element whose name starts with END as any other element', async () => {
        const lines = (await parseFlow(flowWithAction('ENDORSE_Policy', 'Endorse'), 'mermaid')).uml.split('\n');

        expect(lines).to.include('START -->  ENDORSE_Policy');
        expect(lines.filter((line) => /^\w+\(/.test(line) && line.startsWith('END'))).to.deep.equal([
            'ENDORSE_Policy("⚡ <em></em><br/>Endorse"):::actionCalls',
            'END_ENDORSE_Policy(( END )):::endClass',
        ]);
    });

    for (const way of ['TB', 'BT', 'RL', 'LR', 'TD']) {
        it(`Should not leave direction ${way} in a label`, async () => {
            const { uml } = await parseFlow(flowWithAction('Turn', `Set direction ${way} now`), 'mermaid');

            expect(uml).to.include(`Turn("⚡ <em></em><br/>Set directio#110; ${way} now"):::actionCalls`);
        });
    }

    it('Should keep the word direction in every other label', async () => {
        const { uml } = await parseFlow(flowWithAction('Turn', 'Set direction to left'), 'mermaid');

        expect(uml).to.include('<br/>Set direction to left"');
    });
});

describe('Flow Parser - Connections without a label', () => {
    it('Should draw the connection without an empty label', async () => {
        const { uml } = await parseFlow(`<?xml version="1.0" encoding="UTF-8"?>
<Flow xmlns="http://soap.sforce.com/2006/04/metadata">
    <decisions>
        <name>Check</name>
        <label>Check</label>
        <rules>
            <name>Rule_1</name>
            <connector>
                <targetReference>Pause</targetReference>
            </connector>
        </rules>
    </decisions>
    <waits>
        <name>Pause</name>
        <label>Pause</label>
        <waitEvents>
            <name>Later</name>
            <connector>
                <targetReference>Check</targetReference>
            </connector>
        </waitEvents>
    </waits>
    <label>No labels</label>
    <processType>AutoLaunchedFlow</processType>
    <status>Active</status>
</Flow>`, 'mermaid');

        expect(uml.split('\n').filter((line) => /^\w+ -/.test(line))).to.deep.equal([
            'Check --> Pause',
            'Check --> END_Check',
            'Pause --> Check',
            'Pause --> END_Pause',
        ]);
    });
});

describe('Flow Parser - Mermaid Theme Overrides', () => {
    const flowXml = `<?xml version="1.0" encoding="UTF-8"?>
<Flow xmlns="http://soap.sforce.com/2006/04/metadata">
    <actionCalls>
        <name>test_action</name>
        <label>Test Action</label>
        <connector>
            <targetReference>END</targetReference>
        </connector>
    </actionCalls>
    <decisions>
        <name>decision_1</name>
        <label>Decision 1</label>
        <defaultConnector>
            <targetReference>test_action</targetReference>
        </defaultConnector>
        <defaultConnectorLabel>Default</defaultConnectorLabel>
        <rules>
            <name>Rule_1</name>
            <label>Rule 1</label>
            <connector>
                <targetReference>test_action</targetReference>
            </connector>
        </rules>
    </decisions>
    <start>
        <connector>
            <targetReference>decision_1</targetReference>
        </connector>
    </start>
    <label>Theme Test Flow</label>
    <processType>Flow</processType>
    <status>Active</status>
</Flow>`;

    it('Should keep default Mermaid class colors when mermaidTheme is absent', async () => {
        const result = await parseFlow(flowXml, 'mermaid');

        expect(result.uml).to.include('classDef decisions fill:#FDEAF6,color:black,text-decoration:none,max-height:100px');
        expect(result.uml).to.include('classDef actionCalls fill:#D4E4FC,color:black,text-decoration:none,max-height:100px');
    });

    it('Should override only targeted node classes with nested mermaidTheme overrides', async () => {
        const result = await parseFlow(flowXml, 'mermaid', {
            mermaidTheme: {
                decisions: {
                    background: 'F88888',
                    color: 'white',
                },
            },
        });

        expect(result.uml).to.include('classDef decisions fill:#F88888,color:white,text-decoration:none,max-height:100px');
        expect(result.uml).to.include('classDef actionCalls fill:#D4E4FC,color:black,text-decoration:none,max-height:100px');
    });

    it('Should override stroke and Mermaid shape tokens with nested mermaidTheme overrides', async () => {
        const result = await parseFlow(flowXml, 'mermaid', {
            mermaidTheme: {
                actionCalls: {
                    stroke: 'E5E5E5',
                    strokeWidth: '2px',
                    mermaidOpen: '[[',
                    mermaidClose: ']]',
                },
            },
        });

        expect(result.uml).to.include('classDef actionCalls fill:#D4E4FC,color:black,stroke:#E5E5E5,stroke-width:2px,text-decoration:none,max-height:100px');
        expect(result.uml).to.include('test_action[["⚡ <em></em><br/>Test Action"]]:::actionCalls');
    });

    it('Should normalize flat mermaidTheme alias overrides', async () => {
        const result = await parseFlow(flowXml, 'mermaid', {
            mermaidTheme: {
                decisionColor: 'F44444',
                decisionTextColor: 'white',
            },
        });

        expect(result.uml).to.include('classDef decisions fill:#F44444,color:white,text-decoration:none,max-height:100px');
    });

    it('Should render recordRollbacks nodes when present in Flow metadata', async () => {
        const rollbackFlowXml = `<?xml version="1.0" encoding="UTF-8"?>
<Flow xmlns="http://soap.sforce.com/2006/04/metadata">
    <recordRollbacks>
        <name>rollback_1</name>
        <label>Rollback Changes</label>
        <connector>
            <targetReference>END</targetReference>
        </connector>
    </recordRollbacks>
    <start>
        <connector>
            <targetReference>rollback_1</targetReference>
        </connector>
    </start>
    <label>Rollback Flow</label>
    <processType>Flow</processType>
    <status>Active</status>
</Flow>`;

        const result = await parseFlow(rollbackFlowXml, 'mermaid');

        expect(result.uml).to.include('rollback_1[("↩️ <em></em><br/>Rollback Changes")]:::recordRollbacks');
        expect(result.uml).to.include('rollback_1 --> END_rollback_1');
        expect(result.uml).to.include('classDef recordRollbacks fill:#FFF8C9,color:black,text-decoration:none,max-height:100px');
    });
});

describe('Flow Parser - Wait elements and orchestration stages', () => {
    const flowXml = `<?xml version="1.0" encoding="UTF-8"?>
<Flow xmlns="http://soap.sforce.com/2006/04/metadata">
    <orchestratedStages>
        <name>Approval</name>
        <label>Approval stage</label>
        <connector>
            <targetReference>Wait_For_Reply</targetReference>
        </connector>
        <faultConnector>
            <targetReference>Log_Error</targetReference>
        </faultConnector>
        <stageSteps>
            <name>Step_1</name>
            <actionName>Approve</actionName>
            <actionType>stepInteractive</actionType>
            <label>Step 1</label>
        </stageSteps>
    </orchestratedStages>
    <recordCreates>
        <name>Log_Error</name>
        <label>Log Error</label>
    </recordCreates>
    <start>
        <connector>
            <targetReference>Approval</targetReference>
        </connector>
    </start>
    <waits>
        <name>Wait_For_Reply</name>
        <label>Wait for the reply</label>
        <defaultConnectorLabel>No event</defaultConnectorLabel>
        <faultConnector>
            <targetReference>Log_Error</targetReference>
        </faultConnector>
        <waitEvents>
            <name>Reply</name>
            <connector>
                <targetReference>Approval</targetReference>
            </connector>
            <label>Reply &quot;received&quot;</label>
        </waitEvents>
        <waitEvents>
            <name>Timeout</name>
            <connector>
                <targetReference>Log_Error</targetReference>
            </connector>
            <label>3 days</label>
        </waitEvents>
    </waits>
    <label>Approval</label>
    <processType>Orchestrator</processType>
    <status>Active</status>
</Flow>`;

    it('Should draw them with their connections', async () => {
        const lines = (await parseFlow(flowXml, 'mermaid')).uml.split('\n');

        expect(lines).to.include('Approval["📋 <em></em><br/>Approval stage"]:::orchestratedStages');
        expect(lines).to.include('Wait_For_Reply("⏳ <em></em><br/>Wait for the reply"):::waits');
        expect(lines.filter((line) => /^\w+ -/.test(line) || /^END_/.test(line))).to.deep.equal([
            'Approval --> Wait_For_Reply',
            'Approval -. Fault .->Log_Error',
            'Log_Error --> END_Log_Error',
            'START -->  Approval',
            'Wait_For_Reply --> |"Reply #quot;received#quot;"| Approval',
            'Wait_For_Reply --> |"3 days"| Log_Error',
            'Wait_For_Reply --> |"No event"| END_Wait_For_Reply',
            'Wait_For_Reply -. Fault .->Log_Error',
            'END_Log_Error(( END )):::endClass',
            'END_Wait_For_Reply(( END )):::endClass',
        ]);
        expect(lines).to.include('classDef waits fill:#FBEED7,color:black,text-decoration:none,max-height:100px');
        expect(lines).to.include('classDef orchestratedStages fill:#DFF6FF,color:black,text-decoration:none,max-height:100px');
    });

    it('Should describe them in the details of the elements', async () => {
        const { uml } = await parseFlow(flowXml, 'mermaid');

        expect(uml).to.include('### Approval\n');
        expect(uml).to.include('|Type|Orchestrated Stage|');
        expect(uml).to.include('### Wait_For_Reply\n');
        expect(uml).to.include('|Type|Wait|');
    });

    it('Should use the colors of the project for them', async () => {
        const { uml } = await parseFlow(flowXml, 'mermaid', { mermaidTheme: { waitColor: '112233', orchestratedStages: { background: '445566' } } });

        expect(uml).to.include('classDef waits fill:#112233,');
        expect(uml).to.include('classDef orchestratedStages fill:#445566,');
    });
});

describe('Flow Parser - API names reserved by Mermaid', () => {
    for (const name of ['end', 'graph', 'flowchart', 'subgraph', 'style', 'linkStyle', 'classDef', 'class', 'click', 'interpolate', 'href', 'call', 'START']) {
        it(`Should not use ${name} as the id of a box`, async () => {
            const { uml } = await parseFlow(`<?xml version="1.0" encoding="UTF-8"?>
<Flow xmlns="http://soap.sforce.com/2006/04/metadata">
    <actionCalls>
        <name>${name}</name>
        <label>Reserved</label>
        <connector>
            <targetReference>Each</targetReference>
        </connector>
        <faultConnector>
            <targetReference>Check</targetReference>
        </faultConnector>
    </actionCalls>
    <decisions>
        <name>Check</name>
        <label>Check</label>
        <defaultConnector>
            <targetReference>${name}</targetReference>
        </defaultConnector>
        <defaultConnectorLabel>No</defaultConnectorLabel>
        <rules>
            <name>Rule_1</name>
            <connector>
                <targetReference>${name}</targetReference>
            </connector>
            <label>Yes</label>
        </rules>
    </decisions>
    <loops>
        <name>Each</name>
        <label>Each</label>
        <nextValueConnector>
            <targetReference>${name}</targetReference>
        </nextValueConnector>
        <noMoreValuesConnector>
            <targetReference>${name}</targetReference>
        </noMoreValuesConnector>
    </loops>
    <recordCreates>
        <name>Log</name>
        <label>Log</label>
        <connector>
            <targetReference>${name}</targetReference>
        </connector>
        <faultConnector>
            <targetReference>${name}</targetReference>
        </faultConnector>
    </recordCreates>
    <start>
        <connector>
            <targetReference>${name}</targetReference>
        </connector>
        <scheduledPaths>
            <name>Later</name>
            <label>Later</label>
            <connector>
                <targetReference>${name}</targetReference>
            </connector>
        </scheduledPaths>
    </start>
    <label>Reserved names</label>
    <processType>AutoLaunchedFlow</processType>
    <status>Active</status>
</Flow>`, 'mermaid');
            const lines = uml.split('\n');

            expect(lines).to.include(`${name}_("⚡ <em></em><br/>Reserved"):::actionCalls`);
            expect(lines.some((line) => line.startsWith(`click ${name}_ "#${name.toLowerCase()}" `)), 'The link to the details is missing').to.equal(true);
            expect(lines.filter((line) => /^\w+ -/.test(line))).to.deep.equal([
                `${name}_ --> Each`,
                `${name}_ -. Fault .->Check`,
                `Check --> |"Yes"| ${name}_`,
                `Check --> |"No"| ${name}_`,
                `Each --> |"For Each"|${name}_`,
                `Each ---> |"After Last"|${name}_`,
                `Log --> ${name}_`,
                `Log -. Fault .->${name}_`,
                `START --> |"Run Immediately"| ${name}_`,
                `START --> |"Later"| ${name}_`,
            ]);
            expect(uml).to.include(`### ${name}\n`);
        });
    }

    it('Should keep every other API name as the id of its box', async () => {
        const { uml } = await parseFlow(`<?xml version="1.0" encoding="UTF-8"?>
<Flow xmlns="http://soap.sforce.com/2006/04/metadata">
    <actionCalls>
        <name>end_call</name>
        <label>End</label>
    </actionCalls>
    <startElementReference>end_call</startElementReference>
    <label>Start reference</label>
    <processType>AutoLaunchedFlow</processType>
    <status>Active</status>
</Flow>`, 'mermaid');

        expect(uml).to.include('START --> end_call\n');
        expect(uml).to.include('\nend_call(');
    });

    it('Should link the start of an older flow to the box of a reserved name', async () => {
        const { uml } = await parseFlow(`<?xml version="1.0" encoding="UTF-8"?>
<Flow xmlns="http://soap.sforce.com/2006/04/metadata">
    <actionCalls>
        <name>end</name>
        <label>End</label>
    </actionCalls>
    <startElementReference>end</startElementReference>
    <label>Start reference</label>
    <processType>AutoLaunchedFlow</processType>
    <status>Active</status>
</Flow>`, 'mermaid');

        expect(uml).to.include('START --> end_\n');
    });
});
