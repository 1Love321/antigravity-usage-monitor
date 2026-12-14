import test from 'node:test';
import assert from 'node:assert/strict';
import {
  extractActiveBackgroundTasks,
  extractLiveActivity,
  isDaemonBackgroundTaskStep,
} from '../backend/metrics/activity.mjs';
import { extractContextBreakdown } from '../backend/metrics/context.mjs';
import { extractModelSteps } from '../backend/metrics/model-steps.mjs';
import {
  normalizeCachedStep,
  speedMetric,
  streamSpeedMetric,
  summarizeSpeed,
  summarizeTtft,
} from '../backend/metrics/measurement.mjs';

function sample({total=12,ttft='2s',stream='10s',output=1100,thinking=100,response=1000,
  thinkingDuration='4s',tools=false,text=true,status='CORTEX_STEP_STATUS_DONE'}={}) {
  const s={status,type:'CORTEX_STEP_TYPE_PLANNER_RESPONSE',metadata:{
    createdAt:'2026-01-01T00:00:00Z',viewableAt:'2026-01-01T00:00:02Z',
    finishedGeneratingAt:new Date(Date.parse('2026-01-01T00:00:00Z')+total*1000).toISOString(),
    modelUsage:{inputTokens:'500',cacheReadTokens:'2000',outputTokens:String(output),thinkingOutputTokens:String(thinking),responseOutputTokens:String(response)},
  },plannerResponse:{response:text?'answer':'',thinkingDuration,toolCalls:tools?[{}]:[]}};
  const gm={stepIndices:[0],chatModel:{timeToFirstToken:ttft,streamingDuration:stream}};
  return {s,gm};
}
function parse(options) {const {s,gm}=sample(options);return extractModelSteps([s],[gm])[0];}

test('text, tools and mixed output all use total output / full request duration',()=>{
  for(const tools of [false,true])for(const text of [false,true]){
    const step=parse({tools,text});
    assert.equal(speedMetric(step).value,1100/12);
    assert.equal(step.speedBasis,'request_total');
    assert.equal(step.speedSampleEligible,true);
  }
});
test('buffered JSON cannot create a burst peak by shortening native or thinking phase timers',()=>{
  for(const stream of ['0.001s','0.01s','1s','10s',undefined]){
    for(const thinkingDuration of ['0.01s','9.999s',undefined]){
      const step=parse({total:10,ttft:'9.999s',stream,thinkingDuration,output:300,tools:true,text:false});
      assert.equal(step.totalTokPerSec,30);
      assert.equal(step.ttftSec,9.999);
    }
  }
});
test('TTFT is the exact native value, never a token-ratio guess or viewable-event substitute',()=>{
  assert.equal(parse({total:20,ttft:'19.9s',thinkingDuration:'19.95s',tools:true,text:false}).ttftSec,19.9);
  const {s,gm}=sample();delete gm.chatModel.timeToFirstToken;
  const step=extractModelSteps([s],[gm])[0];
  assert.equal(step.ttftSec,null);assert.equal(step.viewableDelaySec,2);
  assert.deepEqual(summarizeTtft([step]),{sampleCount:0,avgSec:null});
});
test('zero TTFT is preserved and malformed or negative durations remain unknown',()=>{
  const zero=parse({ttft:'0s'});
  assert.equal(zero.ttftSec,0);
  assert.equal(summarizeTtft([zero]).avgSec,0);
  for(const ttft of ['-1s','12garbage','NaNs','Infinitys',''])assert.equal(parse({ttft}).ttftSec,null);
});
test('short output keeps the same formula but does not bias the mean',()=>{
  const short=parse({output:13,response:13,thinking:0,total:5.015,stream:'0.118s'});
  assert.equal(short.totalTokPerSec,13/5.015);
  assert.equal(short.speedReason,'short_sample');
  assert.equal(summarizeSpeed([short,parse()]).avgTokPerSec,1100/12);
  assert.equal(summarizeSpeed([short]).avgTokPerSec,null);
  assert.equal(parse({output:50}).speedSampleEligible,true);
});
test('sub-half-second whole requests are withheld, never divided by a tiny interval',()=>{
  const tiny=parse({total:.05,output:1000});
  assert.equal(tiny.totalTokPerSec,null);assert.equal(tiny.speedReason,'short_timing');
  assert.equal(speedMetric(tiny).value,null);
  assert.equal(summarizeSpeed([tiny]).sampleCount,0);
  assert.equal(parse({total:.5,output:100,ttft:'0.1s'}).totalTokPerSec,200);
});
test('weighted mean matches token/time totals and does not average step rates',()=>{
  const a=parse({output:1000,total:10}),b=parse({output:1000,total:20,tools:true});
  const mean=summarizeSpeed([a,b]);
  assert.equal(mean.tokens,2000);assert.equal(mean.seconds,30);
  assert.equal(mean.avgTokPerSec,2000/30);assert.equal(mean.sampleCount,2);
});
test('unfinished, missing-completion and reversed-time requests cannot fabricate speed',()=>{
  const {s,gm}=sample();delete s.metadata.finishedGeneratingAt;
  assert.equal(extractModelSteps([s],[gm])[0].totalTokPerSec,null);
  assert.equal(parse({total:-1}).totalTokPerSec,null);
  assert.equal(parse({total:0}).totalTokPerSec,null);
  assert.equal(parse({status:'CORTEX_STEP_STATUS_GENERATING'}).totalTokPerSec,null);
});
test('cleared steps with a recorded generation end retain their original request speed',()=>{
  const {s,gm}=sample({status:'CORTEX_STEP_STATUS_CLEARED'});
  s.metadata.completedAt='2026-01-01T00:04:00Z';
  const [cleared]=extractModelSteps([s],[gm]);
  assert.equal(cleared.totalDurationSec,12);
  assert.equal(cleared.totalTokPerSec,1100/12);
  assert.equal(cleared.isComplete,true);

  for(const status of ['CORTEX_STEP_STATUS_CANCELED','CORTEX_STEP_STATUS_ERROR','CORTEX_STEP_STATUS_GENERATING']){
    assert.equal(extractModelSteps([{...s,status}],[gm])[0].totalTokPerSec,null);
  }
  const [canceled]=extractModelSteps([{...s,status:'CORTEX_STEP_STATUS_CANCELED'}],[gm]);
  assert.equal(speedMetric(canceled).reason,'canceled');
  delete s.metadata.finishedGeneratingAt;
  assert.equal(extractModelSteps([s],[gm])[0].totalTokPerSec,null);
  const [checkpoint]=extractModelSteps([{...s,type:'CORTEX_STEP_TYPE_CHECKPOINT'}],[gm]);
  assert.equal(speedMetric(checkpoint).value,null);
  assert.equal(speedMetric(checkpoint).reason,'compaction_timing_unavailable');
  assert.equal(summarizeSpeed([checkpoint,canceled]).sampleCount,0);
});
test('zero output is a real zero; malformed or missing output counts cannot produce rates',()=>{
  const zero=parse({output:0,response:0,thinking:0});
  assert.equal(zero.totalTokPerSec,0);assert.equal(zero.responseTokens,0);
  for(const output of [-1,1.5,NaN,Infinity])assert.equal(parse({output}).totalTokPerSec,null);
  const {s,gm}=sample();delete s.metadata.modelUsage.outputTokens;
  assert.equal(extractModelSteps([s],[gm])[0].totalTokPerSec,null);
});
test('missing phase/token breakdown cannot change a valid full-request rate',()=>{
  const {s,gm}=sample();delete s.plannerResponse.thinkingDuration;
  delete s.metadata.modelUsage.thinkingOutputTokens;delete s.metadata.modelUsage.responseOutputTokens;
  delete gm.chatModel.streamingDuration;
  assert.equal(extractModelSteps([s],[gm])[0].totalTokPerSec,1100/12);
});
test('no rate-dependent cap or formula switch at the former 260 TPS boundary',()=>{
  const a=parse({total:10,output:2590,tools:true}),b=parse({total:10,output:2610,tools:true});
  assert.equal(a.totalTokPerSec,259);assert.equal(b.totalTokPerSec,261);
  assert.equal(a.speedBasis,b.speedBasis);
});
test('legacy cache retains billing but cannot masquerade as current measurements',()=>{
  for(const measurementVersion of [undefined,1,2,3]){
    const old={measurementVersion,inputTokens:500,cacheReadTokens:2000,outputTokens:1100,ttftSec:0.4,totalTokPerSec:55};
    const migrated=normalizeCachedStep(old);
    assert.equal(migrated.outputTokens,1100);assert.equal(migrated.inputTokens,500);
    assert.equal(migrated.ttftSec,null);assert.equal(speedMetric(migrated).value,null);
    assert.equal(speedMetric(migrated).reason,'legacy_cache');
  }
});

test('half-second cutoff uses the original nanoseconds, not rounded epoch milliseconds',()=>{
  const {s,gm}=sample({output:100,ttft:'0.1s'});
  s.metadata.createdAt='2026-01-01T00:00:00.000000001Z';
  s.metadata.finishedGeneratingAt='2026-01-01T00:00:00.500000000Z';
  const below=extractModelSteps([s],[gm])[0];
  assert.equal(below.totalDurationSec,.499999999);assert.equal(below.totalTokPerSec,null);
  s.metadata.finishedGeneratingAt='2026-01-01T00:00:00.500000001Z';
  assert.equal(extractModelSteps([s],[gm])[0].totalTokPerSec,200);
  s.metadata.createdAt='2026-01-01T08:00:00.000000001+08:00';
  assert.equal(extractModelSteps([s],[gm])[0].totalTokPerSec,200);
});
test('non-chat generator metadata cannot overwrite matching model timing',()=>{
  const {s,gm}=sample();s.metadata.sourceTrajectoryStepInfo={stepIndex:42};gm.stepIndices=[42];
  const other={stepIndices:[42],tool:{}};
  assert.equal(extractModelSteps([s],[gm,other])[0].nativeTtftSec,2);
  s.metadata.generatorMetadata=[other,{chatModel:{timeToFirstToken:'3s'}}];
  assert.equal(extractModelSteps([s],[gm])[0].nativeTtftSec,3);
});
test('a paginated source step never borrows timing from an unrelated array position',()=>{
  const {s,gm}=sample();s.metadata.sourceTrajectoryStepInfo={stepIndex:42};
  const step=extractModelSteps([s],[gm])[0];
  assert.equal(step.nativeTtftSec,null);assert.equal(step.totalTokPerSec,1100/12);
});
test('contradictory native TTFT is preserved but cannot validate TPS or bias the TTFT mean',()=>{
  const bad=parse({total:5,ttft:'9s'});
  assert.equal(bad.nativeTtftSec,9);assert.equal(bad.totalTokPerSec,null);
  assert.equal(bad.speedReason,'inconsistent_timing');
  assert.deepEqual(summarizeTtft([bad,parse()]),{sampleCount:1,avgSec:2});
});
test('unfinished steps do not enter the TTFT mean even when partial metadata includes TTFT',()=>{
  const partial=parse({status:'CORTEX_STEP_STATUS_GENERATING',ttft:'8s'});
  assert.deepEqual(summarizeTtft([partial,parse()]),{sampleCount:1,avgSec:2});
});
test('coercible non-token values cannot silently become zero or one output token',()=>{
  for(const value of [true,false,' ',[],{}]){
    const {s,gm}=sample();s.metadata.modelUsage.outputTokens=value;
    assert.equal(extractModelSteps([s],[gm])[0].speedReason,'invalid_output_tokens');
  }
});
test('visible buffered text and tools use full time without a rate-dependent switch',()=>{
  const {s,gm}=sample({output:64,thinking:33,response:31,ttft:'7.0108593s',stream:'0.0045919s'});
  s.metadata.finishedGeneratingAt='2026-01-01T00:00:07.015451200Z';
  delete s.plannerResponse.thinkingDuration;
  const step=extractModelSteps([s],[gm])[0];
  assert.equal(step.totalDurationSec,7.0154512);
  assert.equal(speedMetric(step).value,64/7.0154512);
  assert.equal(step.speedBasis,'request_total');
});
test('compaction displays a valid rate and retains billing but is excluded from speed/TTFT means',()=>{
  const {s,gm}=sample();s.type='CORTEX_STEP_TYPE_CHECKPOINT';
  const step=extractModelSteps([s],[gm])[0];
  assert.equal(step.outputTokens,1100);assert.equal(speedMetric(step).value,1100/12);
  assert.equal(summarizeSpeed([step]).sampleCount,0);
  assert.equal(summarizeTtft([step]).sampleCount,0);
});

test('extractLiveActivity covers thinking, partial streaming tool args, multi-tool batch progress, waiting, and post-tool reasoning',()=>{
  // 1. Idle conversation returns null
  assert.equal(extractLiveActivity([], false), null);

  // 2. Streaming thinking
  const thinkingStep = {
    type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
    status: 'CORTEX_STEP_STATUS_GENERATING',
    metadata: { createdAt: '2026-01-01T00:00:10Z' },
    plannerResponse: { thinking: 'Analyzing the telemetry pipeline\nChecking LiveOverviewView layout' },
  };
  const actThink = extractLiveActivity([thinkingStep], true);
  assert.equal(actThink.phase, 'thinking');
  assert.equal(actThink.label, '推理中');
  assert.match(actThink.detail, /Checking LiveOverviewView layout/);

  // 3. Partial JSON tool call while streaming edit_file
  const streamingToolStep = {
    type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
    status: 'CORTEX_STEP_STATUS_STREAMING',
    metadata: { createdAt: '2026-01-01T00:00:12Z' },
    plannerResponse: {
      thinking: 'done thinking',
      toolCalls: [{ name: 'edit_file', argumentsJson: '{"Path":"f:\\\\ppt\\\\sidecars\\\\panel\\\\src\\\\views\\\\LiveOverviewView.js","Replacement":"const a = 1;' }],
    },
  };
  const actPartialTool = extractLiveActivity([streamingToolStep], true);
  assert.equal(actPartialTool.phase, 'tool');
  assert.equal(actPartialTool.label, '修改文件');
  assert.equal(actPartialTool.detail, 'LiveOverviewView.js');

  // 4. Multi-tool batch execution progress ([1/3] -> [2/3] -> post-tool thinking)
  const completedPlannerWith3Tools = {
    type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
    status: 'CORTEX_STEP_STATUS_DONE',
    metadata: { createdAt: '2026-01-01T00:00:10Z', finishedGeneratingAt: '2026-01-01T00:00:12Z' },
    plannerResponse: {
      toolCalls: [
        { name: 'read_file', argumentsJson: JSON.stringify({ Path: '/repo/plugin.json' }) },
        { name: 'run_command', argumentsJson: JSON.stringify({ CommandLine: 'npm test', toolSummary: '运行单元测试' }) },
        { name: 'edit_file', argumentsJson: JSON.stringify({ Path: '/repo/main.mjs' }) },
      ],
    },
  };
  const toolResult1Done = {
    type: 'CORTEX_STEP_TYPE_GENERIC',
    status: 'CORTEX_STEP_STATUS_DONE',
    metadata: { createdAt: '2026-01-01T00:00:12Z', completedAt: '2026-01-01T00:00:13Z' },
  };
  // After 1st tool finishes, 2nd tool (run_command) is active -> [2/3] 执行命令 · 运行单元测试 (npm test)
  const actBatch2 = extractLiveActivity([completedPlannerWith3Tools, toolResult1Done], true);
  assert.equal(actBatch2.phase, 'tool');
  assert.equal(actBatch2.label, '执行命令');
  assert.equal(actBatch2.stepProgress, '2/3');
  assert.equal(actBatch2.detail, '运行单元测试 (npm test)');

  // When all 3 tools are done and conversation is still running -> shows last completed tool & actual file/command
  const toolResult2Done = { ...toolResult1Done, metadata: { completedAt: '2026-01-01T00:00:15Z' } };
  const toolResult3Done = { ...toolResult1Done, metadata: { completedAt: '2026-01-01T00:00:16Z' } };
  const actPostTools = extractLiveActivity(
    [completedPlannerWith3Tools, toolResult1Done, toolResult2Done, toolResult3Done],
    true
  );
  assert.equal(actPostTools.phase, 'thinking');
  assert.equal(actPostTools.label, '修改文件');
  assert.equal(actPostTools.detail, 'main.mjs');

  // Preserve underscores and leading digits in literal tool args and merged batch summaries
  const searchBatch = {
    ...completedPlannerWith3Tools,
    plannerResponse: {
      toolCalls: ['file_name', '2_part'].map((query) => ({ name: 'grep_search', args: { query } })),
    },
  };
  const searchesDone = extractLiveActivity([searchBatch, toolResult1Done, toolResult2Done], true);
  assert.equal(searchesDone.detail, 'file_name, 2_part');

  // INTERRUPTED / INVALID terminal statuses are recognized as completed steps (not stuck active)
  const interruptedTool = {
    type: 'CORTEX_STEP_TYPE_RUN_COMMAND',
    status: 'CORTEX_STEP_STATUS_INTERRUPTED',
    metadata: {
      createdAt: '2026-01-01T00:00:18Z',
      toolCall: { name: 'run_command', argumentsJson: JSON.stringify({ CommandLine: '1_run_check --flag' }) },
    },
  };
  const actInterrupted = extractLiveActivity([interruptedTool], true);
  assert.equal(actInterrupted.phase, 'thinking');
  const actInterruptedCmd = extractLiveActivity([{ ...interruptedTool, status: 'CORTEX_STEP_STATUS_RUNNING' }], true);
  assert.equal(actInterruptedCmd.detail, '1_run_check --flag');

  // 5. Waiting for user confirmation on command step
  const waitingStep = {
    type: 'CORTEX_STEP_TYPE_RUN_COMMAND',
    status: 'CORTEX_STEP_STATUS_WAITING',
    metadata: {
      createdAt: '2026-01-01T00:00:20Z',
      toolCall: { name: 'run_command', argumentsJson: JSON.stringify({ toolSummary: '安装依赖包' }) },
    },
  };
  const actWait = extractLiveActivity([waitingStep], true);
  assert.equal(actWait.phase, 'waiting');
  assert.equal(actWait.label, '等待确认 · 执行命令');
  assert.equal(actWait.detail, '安装依赖包');

  // 6. transcript.jsonl format (snake_case tool_calls + JSON-encoded string args + DONE status)
  const transcriptPlannerStep = {
    step_index: 7,
    source: 'MODEL',
    type: 'PLANNER_RESPONSE',
    status: 'DONE',
    created_at: '2026-11-10T10:29:49Z',
    thinking: 'Inspecting project files',
    tool_calls: [
      {
        name: 'read_file',
        args: {
          Path: '"f:\\\\ppt\\\\1111\\\\antigravity-usage-monitor\\\\plugin.json"',
        },
      },
      {
        name: 'run_command',
        args: {
          CommandLine: '"Get-ChildItem -Path \\"f:\\\\ppt\\""',
          toolSummary: '"列出插件项目全部源文件"',
        },
      },
    ],
  };
  const transcriptGenericDone = {
    step_index: 8,
    source: 'MODEL',
    type: 'GENERIC',
    status: 'DONE',
    created_at: '2026-11-10T10:29:57Z',
    content: 'Showing lines 1-12 of 12',
  };
  const actTranscript1 = extractLiveActivity([transcriptPlannerStep], true);
  assert.equal(actTranscript1.phase, 'tool');
  assert.equal(actTranscript1.label, '读取文件');
  assert.equal(actTranscript1.stepProgress, '1/2');
  assert.equal(actTranscript1.detail, 'plugin.json');

  const actTranscript2 = extractLiveActivity([transcriptPlannerStep, transcriptGenericDone], true);
  assert.equal(actTranscript2.phase, 'tool');
  assert.equal(actTranscript2.label, '执行命令');
  assert.equal(actTranscript2.stepProgress, '2/2');
  assert.equal(actTranscript2.detail, '列出插件项目全部源文件 (Get-ChildItem -Path "f:\\ppt")');
});

test('extractModelSteps tracks sequential user turns, merges consecutive prompts, marks media, and strips compaction context summaries', () => {
  const mkModelStep = (stepIndex) => ({
    status: 'CORTEX_STEP_STATUS_DONE',
    type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
    metadata: {
      sourceTrajectoryStepInfo: { stepIndex },
      createdAt: '2026-01-01T00:00:00Z',
      finishedGeneratingAt: '2026-01-01T00:00:02Z',
      modelUsage: { inputTokens: '100', cacheReadTokens: '200', outputTokens: '80' },
    },
    plannerResponse: { response: 'ok' },
  });

  const steps = extractModelSteps([
    {
      type: 'CORTEX_STEP_TYPE_USER_INPUT',
      userInput: { userResponse: '第一轮提问' },
    },
    mkModelStep(1),
    { type: 'CORTEX_STEP_TYPE_VIEW_FILE' },
    mkModelStep(3),
    {
      type: 'CORTEX_STEP_TYPE_USER_INPUT',
      userInput: { userResponse: '取消前一句' },
    },
    {
      type: 'CORTEX_STEP_TYPE_USER_INPUT',
      userInput: { userResponse: '第二轮补充提问', media: [{}] },
    },
    mkModelStep(7),
    {
      type: 'USER_INPUT',
      content:
        '<CONTEXT_SUMMARY><USER_REQUEST>旧摘要文本</USER_REQUEST></CONTEXT_SUMMARY>\n<USER_REQUEST>\n  第三轮真实提问  \n</USER_REQUEST>\n<ADDITIONAL_METADATA>ignored</ADDITIONAL_METADATA>',
    },
    mkModelStep(9),
  ]);

  assert.equal(steps.length, 4);
  assert.equal(steps[0].turnIndex, 1);
  assert.equal(steps[0].isTurnStart, true);
  assert.equal(steps[0].turnPrompt, '第一轮提问');

  assert.equal(steps[1].turnIndex, 1);
  assert.equal(steps[1].isTurnStart, false);
  assert.equal(steps[1].turnPrompt, undefined);

  assert.equal(steps[2].turnIndex, 2);
  assert.equal(steps[2].isTurnStart, true);
  assert.equal(steps[2].turnPrompt, '取消前一句\n第二轮补充提问 [附图]');

  assert.equal(steps[3].turnIndex, 3);
  assert.equal(steps[3].isTurnStart, true);
  assert.equal(steps[3].turnPrompt, '第三轮真实提问');
});

test('extractContextBreakdown parses split top-level SKILLS, RULES, SUBAGENTS, and PLUGINS groups without dropping tokens', () => {
  const breakdown = extractContextBreakdown({
    chatStartMetadata: {
      contextWindowMetadata: {
        estimatedTokensUsed: 148852,
        maxContextTokens: 256000,
        tokenBreakdown: {
          totalTokens: 148852,
          groups: [
            { type: 'TOKEN_TYPE_SYSTEM_PROMPT', name: 'System Prompt', numTokens: 5505 },
            { type: 'TOKEN_TYPE_MCP_TOOLS', name: 'Mcp Tools', numTokens: 234 },
            { type: 'TOKEN_TYPE_SUBAGENTS', name: 'Subagents', numTokens: 1741 },
            { type: 'TOKEN_TYPE_SKILLS', name: 'Skills', numTokens: 2201 },
            { type: 'TOKEN_TYPE_PLUGINS', name: 'Plugins', numTokens: 1601 },
            { type: 'TOKEN_TYPE_RULES', name: 'Rules', numTokens: 2282 },
            { type: 'TOKEN_TYPE_TOOLS', name: 'Tools', numTokens: 8857 },
            {
              type: 'TOKEN_TYPE_CHAT_MESSAGES',
              name: 'Chat Messages',
              numTokens: 126431,
              children: [
                { name: '2449: CHECKPOINT', numTokens: 5087 },
                { name: '2450: USER_INPUT', numTokens: 281 },
                { name: '2455: SYSTEM_MESSAGE', numTokens: 179 },
                { name: '2502: PLANNER_RESPONSE', numTokens: 15017 },
                { name: '2503: GENERIC', numTokens: 105867 },
              ],
            },
          ],
        },
      },
    },
  });

  assert.ok(breakdown);
  assert.equal(breakdown.skillsTokens, 2201);
  assert.equal(breakdown.userRulesTokens, 2282);
  assert.equal(breakdown.systemPromptTokens, 5505 + 1741 + 1601);
  assert.equal(breakdown.mcpToolsTokens, 234);
  assert.equal(breakdown.systemToolsTokens, 8857);
  assert.equal(breakdown.checkpointTokens, 5087);
  assert.equal(breakdown.userInputTokens, 281);
  assert.equal(breakdown.subagentTokens, 179);
  assert.equal(breakdown.assistantTokens, 15017);
  assert.equal(breakdown.toolResultsTokens, 105867);
  assert.equal(breakdown.messagesTokens, 126431);
  assert.equal(breakdown.totalTokens, 148852);
});

test('extractLiveActivity supports update_steps checklist (RPC, transcript, partial JSON, turn isolation) and update_focus', () => {
  // 1. Streaming partial update_steps JSON extracts actionKey + partial taskSteps
  const partialStepsStep = {
    type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
    status: 'CORTEX_STEP_STATUS_STREAMING',
    metadata: { createdAt: '2026-01-01T00:00:05Z' },
    plannerResponse: {
      toolCalls: [
        {
          name: 'update_steps',
          argumentsJson:
            '{"steps":[{"title":"Inspect overlay anchors","status":"done"},{"title":"Wire running_only mode","status":"in_progress"},{"title":"Run test',
        },
      ],
    },
  };
  const actPartial = extractLiveActivity([partialStepsStep], true);
  assert.equal(actPartial.phase, 'tool');
  assert.equal(actPartial.actionKey, 'update_steps');
  assert.ok(actPartial.taskSteps);
  assert.equal(actPartial.taskSteps.total, 2);
  assert.equal(actPartial.taskSteps.done, 1);
  assert.equal(actPartial.taskSteps.inProgress, 1);
  assert.equal(actPartial.taskSteps.currentTitle, 'Wire running_only mode');
  assert.deepEqual(actPartial.taskSteps.items, [
    { title: 'Inspect overlay anchors', status: 'done' },
    { title: 'Wire running_only mode', status: 'in_progress' },
  ]);

  // 2. Full update_steps + update_focus in same turn persists taskSteps across subsequent tool calls
  const userTurn1 = {
    type: 'CORTEX_STEP_TYPE_USER_INPUT',
    userInput: { userResponse: 'Old turn request' },
  };
  const oldTurnSteps = {
    type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
    status: 'CORTEX_STEP_STATUS_DONE',
    metadata: { createdAt: '2026-01-01T00:00:01Z' },
    plannerResponse: {
      toolCalls: [
        {
          name: 'update_steps',
          argumentsJson: JSON.stringify({
            steps: [{ title: 'Stale old turn step', status: 'done' }],
          }),
        },
      ],
    },
  };
  const userTurn2 = {
    type: 'CORTEX_STEP_TYPE_USER_INPUT',
    userInput: { userResponse: 'Current turn request' },
  };
  const updateFocusStep = {
    type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
    status: 'CORTEX_STEP_STATUS_STREAMING',
    metadata: { createdAt: '2026-01-01T00:00:10Z' },
    plannerResponse: {
      toolCalls: [
        {
          name: 'update_focus',
          argumentsJson: JSON.stringify({ focus: 'Refining multi-session popover bounds' }),
        },
      ],
    },
  };
  const actFocus = extractLiveActivity([userTurn1, oldTurnSteps, userTurn2, updateFocusStep], true);
  assert.equal(actFocus.phase, 'tool');
  assert.equal(actFocus.actionKey, 'update_focus');
  assert.equal(actFocus.detail, 'Refining multi-session popover bounds');
  assert.equal(actFocus.taskSteps, undefined, 'Previous turn update_steps must not leak after latest USER_INPUT');

  // 3. transcript.jsonl format with 14 steps caps items at 12 while keeping accurate counts, and carries forward onto edit_file
  const fourteenSteps = Array.from({ length: 14 }, (_, i) => ({
    title: `Checklist item ${i + 1}`,
    status: i < 4 ? 'done' : i === 4 ? 'in_progress' : i === 5 ? 'failed' : i === 6 ? 'skipped' : 'pending',
  }));
  const transcriptStepsPlanner = {
    step_index: 12,
    type: 'PLANNER_RESPONSE',
    status: 'DONE',
    created_at: '2026-01-01T00:00:12Z',
    tool_calls: [
      {
        name: 'update_steps',
        args: { steps: JSON.stringify(fourteenSteps) },
      },
    ],
  };
  const transcriptStepsResult = {
    step_index: 13,
    type: 'GENERIC',
    status: 'DONE',
    created_at: '2026-01-01T00:00:13Z',
  };
  const followUpEdit = {
    step_index: 14,
    type: 'PLANNER_RESPONSE',
    status: 'DONE',
    created_at: '2026-01-01T00:00:14Z',
    tool_calls: [
      {
        name: 'edit_file',
        args: { Path: '"f:\\\\repo\\\\LiveActivityWidget.js"' },
      },
    ],
  };
  const actCarried = extractLiveActivity(
    [userTurn2, transcriptStepsPlanner, transcriptStepsResult, followUpEdit],
    true
  );
  assert.equal(actCarried.phase, 'tool');
  assert.equal(actCarried.actionKey, 'edit_file');
  assert.equal(actCarried.detail, 'LiveActivityWidget.js');
  assert.ok(actCarried.taskSteps);
  assert.equal(actCarried.taskSteps.total, 14);
  assert.equal(actCarried.taskSteps.done, 4);
  assert.equal(actCarried.taskSteps.inProgress, 1);
  assert.equal(actCarried.taskSteps.failed, 1);
  assert.equal(actCarried.taskSteps.skipped, 1);
  assert.equal(actCarried.taskSteps.currentTitle, 'Checklist item 5');
  assert.equal(actCarried.taskSteps.items.length, 12);
});

test('extractLiveActivity preserves background task tracking and update_steps checklist after turn finishes', () => {
  const userTurn = {
    idx: 10,
    type: 'CORTEX_STEP_TYPE_USER_INPUT',
    status: 'CORTEX_STEP_STATUS_DONE',
    userInput: { userResponse: 'Rebuild bundle and verify tests' },
  };
  const stepsStep = {
    idx: 11,
    type: 'CORTEX_STEP_TYPE_GENERIC',
    status: 'CORTEX_STEP_STATUS_DONE',
    metadata: {
      createdAt: '2026-11-28T07:50:00Z',
      toolCall: {
        name: 'update_steps',
        argumentsJson: JSON.stringify({
          steps: [
            { title: 'Edit panel files', status: 'done' },
            { title: 'Run regression tests', status: 'in_progress' },
            { title: 'Sync plugin mirror', status: 'pending' },
            { title: 'Report results', status: 'pending' },
          ],
        }),
      },
    },
  };
  const bgCmdStep = {
    idx: 12,
    type: 'CORTEX_STEP_TYPE_RUN_COMMAND',
    status: 'CORTEX_STEP_STATUS_RUNNING',
    metadata: {
      createdAt: '2026-11-28T07:51:00Z',
      toolCall: {
        name: 'run_command',
        argumentsJson: JSON.stringify({
          CommandLine: 'node --test',
          toolSummary: 'Rebuild bundle and run all regression tests',
        }),
      },
    },
    taskDetails: {
      id: 'conv-bg/task-12',
      title: 'Rebuild bundle and run all regression tests',
      movedToBackgroundAt: '2026-11-28T07:51:05Z',
    },
  };
  const daemonStep = {
    idx: 13,
    type: 'CORTEX_STEP_TYPE_RUN_COMMAND',
    status: 'CORTEX_STEP_STATUS_RUNNING',
    metadata: {
      createdAt: '2026-11-28T07:51:02Z',
      toolCall: {
        name: 'run_command',
        argumentsJson: JSON.stringify({
          CommandLine: 'npm run dev',
          IsDaemon: true,
          toolSummary: 'Dev server daemon',
        }),
      },
    },
    taskDetails: {
      id: 'conv-bg/task-13',
      title: 'Dev server daemon',
      movedToBackgroundAt: '2026-11-28T07:51:03Z',
    },
  };
  const turnEndReply = {
    idx: 14,
    type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
    status: 'CORTEX_STEP_STATUS_DONE',
    metadata: {
      createdAt: '2026-11-28T07:51:10Z',
      finishedGeneratingAt: '2026-11-28T07:51:12Z',
    },
    plannerResponse: {
      response: '回归套件正在后台跑完剩余用例，稍等片刻拿到全绿结果后再同步。',
    },
  };

  assert.equal(isDaemonBackgroundTaskStep(daemonStep), true);
  assert.equal(isDaemonBackgroundTaskStep(bgCmdStep), false);

  // 1. After turn ends (PLANNER_RESPONSE DONE), active non-daemon background task keeps live tracking + 1/4 taskSteps
  const activeList = extractActiveBackgroundTasks([userTurn, stepsStep, bgCmdStep, daemonStep, turnEndReply]);
  assert.equal(activeList.length, 1);
  assert.equal(activeList[0].id, 'conv-bg/task-12');

  const actBg = extractLiveActivity([userTurn, stepsStep, bgCmdStep, daemonStep, turnEndReply], true);
  assert.equal(actBg.phase, 'tool');
  assert.equal(actBg.actionKey, 'background_task');
  assert.equal(actBg.detail, 'Rebuild bundle and run all regression tests');
  assert.equal(actBg.startedAtMs, Date.parse('2026-11-28T07:51:00Z'));
  assert.equal(actBg.signature, 'bg-task:conv-bg/task-12:Rebuild bundle and run all regression tests');
  assert.ok(actBg.taskSteps);
  assert.equal(actBg.taskSteps.done, 1);
  assert.equal(actBg.taskSteps.total, 4);
  assert.equal(actBg.taskSteps.currentTitle, 'Run regression tests');

  // 2. Standalone active background step (fast-path poll) produces identical signature & detail (zero timer reset)
  const actFastPath = extractLiveActivity([bgCmdStep], true);
  assert.equal(actFastPath.actionKey, 'background_task');
  assert.equal(actFastPath.signature, actBg.signature);
  assert.equal(actFastPath.startedAtMs, actBg.startedAtMs);

  // 3. Multiple concurrent background tasks + schedule timer actionKey
  const bgTimerStep = {
    idx: 15,
    type: 'CORTEX_STEP_TYPE_GENERIC',
    status: 'CORTEX_STEP_STATUS_RUNNING',
    metadata: {
      createdAt: '2026-11-28T07:52:00Z',
      toolCall: {
        name: 'schedule',
        argumentsJson: JSON.stringify({ DurationSeconds: 65, Prompt: 'Check CI' }),
      },
    },
    taskDetails: {
      id: 'conv-bg/task-15',
      title: '1m 5s timer',
      movedToBackgroundAt: '2026-11-28T07:52:01Z',
    },
  };
  const actMulti = extractLiveActivity([userTurn, bgCmdStep, bgTimerStep, turnEndReply], true);
  assert.equal(actMulti.actionKey, 'schedule');
  assert.equal(actMulti.stepProgress, '2');
  assert.equal(actMulti.detail, '1m 5s timer (+1)');

  // 4. Active foreground streaming step still takes priority over background tasks
  const activeStreaming = {
    idx: 16,
    type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
    status: 'CORTEX_STEP_STATUS_GENERATING',
    metadata: { createdAt: '2026-11-28T07:52:10Z' },
    plannerResponse: { response: 'Writing final summary now...' },
  };
  const actForeground = extractLiveActivity([userTurn, bgCmdStep, activeStreaming], true);
  assert.equal(actForeground.phase, 'responding');
  assert.equal(actForeground.actionKey, 'responding');

  // 5. Append-only transcript.jsonl stale RUNNING lines (without taskDetails) never trigger false background task
  const staleTranscriptRunning = {
    step_index: 12,
    type: 'GENERIC',
    status: 'RUNNING',
    created_at: '2026-11-28T07:51:00Z',
    content: 'Tool is running as a background task',
  };
  assert.deepEqual(extractActiveBackgroundTasks([staleTranscriptRunning]), []);
});

test('Issue #98: streamSpeedMetric computes outputTokens / nativeStreamSec while preserving full-request TPS and rejecting <0.5s buffered bursts', () => {
  // 1. Exact Issue #98 example: gemini-4-carbon-medium (750 out, 65 thinking, 16.612s TTFT, 8.115s stream, 24.727s total)
  const carbon = parse({
    total: 24.727,
    ttft: '16.612s',
    stream: '8.115s',
    output: 750,
    thinking: 65,
    response: 685,
    thinkingDuration: '1.2s',
  });
  assert.ok(Math.abs(speedMetric(carbon).value - 750 / 24.727) < 1e-9);
  assert.ok(Math.abs(summarizeSpeed([carbon]).avgTokPerSec - 750 / 24.727) < 1e-9);

  const sm = streamSpeedMetric(carbon);
  assert.ok(Math.abs(sm.value - 750 / 8.115) < 1e-9);
  assert.equal(sm.tokens, 750);
  assert.equal(sm.thinkingTokens, 65);
  assert.equal(sm.seconds, 8.115);
  assert.equal(sm.bufferedHint, false);
  assert.equal(sm.reason, null);

  // 2. Buffered tool calls & short visible-text bursts (<0.5s nativeStreamSec) return null while full-request TPS stays intact
  for (const stream of ['0.001s', '0.0045919s', '0.01s', '0.118s', '0.499s']) {
    const burst = parse({
      total: 10,
      ttft: '9.5s',
      stream,
      output: 300,
      thinking: 120,
      response: 180,
      tools: true,
      text: false,
    });
    assert.equal(speedMetric(burst).value, 30);
    const burstSm = streamSpeedMetric(burst);
    assert.equal(burstSm.value, null, `stream=${stream} must be withheld`);
    assert.equal(burstSm.reason, 'short_stream_timing');
  }

  // Exact 0.5s boundary is accepted
  const boundary = parse({ total: 2, ttft: '1.5s', stream: '0.5s', output: 100, thinking: 0, response: 100 });
  assert.equal(streamSpeedMetric(boundary).value, 200);

  // 3. Missing streamingDuration -> stream_timing_unavailable
  const { s: noStreamStep, gm: noStreamGm } = sample();
  delete noStreamGm.chatModel.streamingDuration;
  const parsedNoStream = extractModelSteps([noStreamStep], [noStreamGm])[0];
  assert.equal(streamSpeedMetric(parsedNoStream).value, null);
  assert.equal(streamSpeedMetric(parsedNoStream).reason, 'stream_timing_unavailable');

  // 4. Inconsistent clocks (stream > total + 0.01 or ttft > total + 0.01) -> inconsistent_timing
  const badStream = parse({ total: 5, ttft: '1s', stream: '6s', output: 300 });
  assert.equal(streamSpeedMetric(badStream).value, null);
  assert.equal(streamSpeedMetric(badStream).reason, 'inconsistent_timing');

  const badTtft = parse({ total: 5, ttft: '9s', stream: '2s', output: 300 });
  assert.equal(streamSpeedMetric(badTtft).value, null);
  assert.equal(streamSpeedMetric(badTtft).reason, 'inconsistent_timing');

  // 5. Incomplete, canceled, and legacy cached steps cannot produce streaming speed
  assert.equal(streamSpeedMetric(parse({ status: 'CORTEX_STEP_STATUS_CANCELED' })).value, null);
  assert.equal(streamSpeedMetric(parse({ status: 'CORTEX_STEP_STATUS_GENERATING' })).value, null);
  assert.equal(
    streamSpeedMetric(normalizeCachedStep({ measurementVersion: 3, outputTokens: 500, nativeStreamSec: 5 })).value,
    null
  );

  // 6. Tool call whose thinking duration significantly exceeds nativeStreamSec sets bufferedHint
  const bufferedTool = parse({
    total: 10,
    ttft: '8.5s',
    stream: '1.0s',
    output: 500,
    thinking: 400,
    response: 100,
    thinkingDuration: '8.0s',
    tools: true,
    text: false,
  });
  const bufferedSm = streamSpeedMetric(bufferedTool);
  assert.equal(bufferedSm.value, 500);
  assert.equal(bufferedSm.bufferedHint, true);
});

test('Issue #98: stream_tps stays default-off across all 4 surfaces and renders overview card, capsule, CLI statusline, and step column cleanly', async () => {
  const [
    normMod,
    i18nMod,
    metricRegMod,
    stepColMod,
    cliCfgMod,
  ] = await Promise.all([
    import('../shared/settings-normalization.mjs'),
    import('../src/i18n/index.js'),
    import('../src/registries/metricRegistry.js'),
    import('../src/registries/stepColumnRegistry.js'),
    import('../backend/cli/render.mjs'),
  ]);

  // Opt-in only: present in candidate lists, absent from defaults
  assert.equal(normMod.OVERVIEW_METRIC_KEYS.includes('stream_tps'), true);
  assert.equal(normMod.TOPBAR_SLOT_KEYS.includes('stream_tps'), true);
  assert.equal(normMod.STEP_TABLE_COLUMN_KEYS.includes('stream_tps'), true);
  assert.equal(normMod.DEFAULT_OVERVIEW_METRICS.includes('stream_tps'), false);
  assert.equal(normMod.DEFAULT_TOPBAR_SLOTS.includes('stream_tps'), false);
  assert.equal(normMod.DEFAULT_STEP_TABLE_COLUMNS.includes('stream_tps'), false);

  i18nMod.setI18nLanguage('zh-CN');
  const cell = metricRegMod.resolveOverviewMetricCell('stream_tps', {
    active: {
      stepCount: 3,
      isRunning: false,
      latestStreamTokPerSec: 92.4,
      latestStreamSec: 8.115,
      latestOutputTokens: 750,
      latestThinkingTokens: 65,
      latestStreamBufferedHint: false,
      activeModelShort: 'carbon-4-medium',
    },
  });
  assert.equal(cell.valueText, '92.4 tok/s');
  assert.equal(cell.subText, '750 / 8.12s');
  assert.match(cell.tooltip, /750 tok.*65.*8\.12s/);

  const missingCell = metricRegMod.resolveOverviewMetricCell('stream_tps', {
    active: {
      stepCount: 3,
      latestStreamTokPerSec: null,
      latestStreamSpeedReason: 'short_stream_timing',
      activeModelShort: 'carbon-4-medium',
    },
  });
  assert.equal(missingCell.valueText, '—');
  assert.match(missingCell.tooltip, /<0\.5s/);

  const series = metricRegMod.extractOverviewMetricSeries('stream_tps', [
    { streamTokPerSec: 92.4 },
    { streamTokPerSec: null },
    { streamTokPerSec: 81.2 },
  ]);
  assert.deepEqual(series, [81.2, 92.4]);

  const capPres = metricRegMod.resolveCapsuleMetricPresentation(
    'stream_tps',
    { hasTelemetry: true, streamTps: 92.4 },
    100
  );
  assert.equal(capPres.metric, 'stream_tps');
  assert.equal(capPres.prefix, '流');
  assert.equal(capPres.text, '92.4 t/s');

  assert.equal(stepColMod.STEP_COLUMN_REGISTRY.stream_tps.sortValue({ streamTokPerSec: 92.4 }), 92.4);
  assert.equal(stepColMod.STEP_COLUMN_REGISTRY.stream_tps.sortValue({ streamTokPerSec: null }), null);

  // CLI statusLine capsule & JSON output (explicit language + color flags for locale-independent CI)
  const cliLineZh = cliCfgMod.formatCliStatusLineCapsule(
    { hasTelemetry: true, tps: 30.3, streamTps: 92.4, ttft: 16.6 },
    { slots: ['tps', 'stream_tps', 'ttft'], language: 'zh-CN', color: false }
  );
  assert.match(cliLineZh, /30\.3 t\/s/);
  assert.match(cliLineZh, /流 92\.4 t\/s/);

  const cliLineEn = cliCfgMod.formatCliStatusLineCapsule(
    { hasTelemetry: true, tps: 30.3, streamTps: 92.4, ttft: 16.6 },
    { slots: ['tps', 'stream_tps', 'ttft'], language: 'en-US', color: false }
  );
  assert.match(cliLineEn, /30\.3 t\/s/);
  assert.match(cliLineEn, /S 92\.4 t\/s/);

  const cliLineSolo = cliCfgMod.formatCliStatusLineCapsule(
    { hasTelemetry: true, streamTps: 92.4, ttft: 16.6 },
    { slots: ['stream_tps', 'ttft'], language: 'zh-CN', color: false }
  );
  assert.match(cliLineSolo, /92\.4 t\/s/);
  assert.doesNotMatch(cliLineSolo, /流 92\.4 t\/s/);

  const cliJson = cliCfgMod.buildCliJsonStatusOutput({
    hasTelemetry: true,
    tps: 30.3,
    streamTps: 92.4,
    avgTps: 45.1,
    ttft: 16.6,
  });
  assert.equal(cliJson.speed.tps, 30.3);
  assert.equal(cliJson.speed.streamTps, 92.4);
});

test('extractActiveBackgroundTasks reconciles manage_task(kill/cancel) and post-task server restarts without suppressing genuine long-running tasks', () => {
  const makeBgTaskStep = (idx, id, title, createdAt, movedAt, extraMeta = {}) => ({
    idx,
    type: 'CORTEX_STEP_TYPE_RUN_COMMAND',
    status: 'CORTEX_STEP_STATUS_RUNNING',
    metadata: {
      createdAt,
      sourceTrajectoryStepInfo: { stepIndex: idx, cascadeId: extraMeta.cascadeId || 'conv-1' },
      toolCall: {
        name: 'run_command',
        argumentsJson: JSON.stringify({ CommandLine: 'npm run build', toolSummary: title }),
      },
    },
    taskDetails: {
      id,
      title,
      movedToBackgroundAt: movedAt || createdAt,
    },
  });
  const makeManageTaskStep = (idx, action, taskId, createdAt, opts = {}) => ({
    idx,
    type: 'CORTEX_STEP_TYPE_GENERIC',
    status: opts.status || 'CORTEX_STEP_STATUS_DONE',
    ...(opts.error ? { error: opts.error } : {}),
    ...(opts.errorMessage ? { errorMessage: opts.errorMessage } : {}),
    metadata: {
      createdAt,
      ...(opts.completedAt ? { completedAt: opts.completedAt } : {}),
      sourceTrajectoryStepInfo: { stepIndex: idx, cascadeId: opts.cascadeId || 'conv-1' },
      toolCall: {
        name: opts.toolName || 'manage_task',
        argumentsJson: JSON.stringify({ Action: action, TaskId: taskId }),
      },
    },
  });
  const makeRestartNotice = (idx, createdAt, { system = true, cascadeId = 'conv-1' } = {}) =>
    system
      ? {
          idx,
          type: 'CORTEX_STEP_TYPE_SYSTEM_MESSAGE',
          status: 'CORTEX_STEP_STATUS_DONE',
          metadata: {
            createdAt,
            sourceTrajectoryStepInfo: { stepIndex: idx, cascadeId },
          },
          systemMessage: {
            message: `[Message] timestamp=${createdAt} sender=system content=[Notice] All your background tasks have been stopped due to server restart.`,
          },
        }
      : {
          idx,
          type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
          status: 'CORTEX_STEP_STATUS_DONE',
          metadata: {
            createdAt,
            sourceTrajectoryStepInfo: { stepIndex: idx, cascadeId },
          },
          plannerResponse: {
            response: 'Quoting "[Notice] All your background tasks have been stopped due to server restart." in discussion.',
          },
        };

  // 1. Pre-task restart notice, non-system mentions, list/status/send_input, failed/canceled kills, and cross-conv kills do NOT hide an active 6h task
  const preRestart = makeRestartNotice(10, '2026-12-14T00:00:00Z');
  const longTask = makeBgTaskStep(131, 'conv-1/task-131', 'Build project artifact', '2026-12-14T01:00:00Z', '2026-12-14T01:00:10Z');
  const concurrentTask = makeBgTaskStep(140, 'conv-1/task-140', 'Long training run', '2026-12-14T01:05:00Z', '2026-12-14T01:05:10Z');
  const quotedRestart = makeRestartNotice(145, '2026-12-14T02:00:00Z', { system: false });
  const listStep = makeManageTaskStep(150, 'list', '', '2026-12-14T02:05:00Z');
  const statusStep = makeManageTaskStep(151, 'status', 'conv-1/task-131', '2026-12-14T02:06:00Z');
  const inputStep = makeManageTaskStep(152, 'send_input', 'conv-1/task-131', '2026-12-14T02:07:00Z');
  const errKill = makeManageTaskStep(153, 'kill', 'conv-1/task-131', '2026-12-14T02:08:00Z', {
    status: 'CORTEX_STEP_STATUS_ERROR',
    errorMessage: { message: 'transient rpc failure' },
  });
  const cancelledKill = makeManageTaskStep(154, 'kill', 'conv-1/task-131', '2026-12-14T02:09:00Z', {
    status: 'CORTEX_STEP_STATUS_CANCELED',
  });
  const crossConvKill = makeManageTaskStep(155, 'kill', 'conv-2/task-131', '2026-12-14T02:10:00Z', {
    cascadeId: 'conv-2',
  });
  const endTurn = {
    idx: 160,
    type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
    status: 'CORTEX_STEP_STATUS_DONE',
    metadata: { createdAt: '2026-12-14T07:00:00Z', finishedGeneratingAt: '2026-12-14T07:00:05Z' },
    plannerResponse: { response: 'Still waiting on background build.' },
  };

  const keptBoth = extractActiveBackgroundTasks([
    preRestart,
    longTask,
    concurrentTask,
    quotedRestart,
    listStep,
    statusStep,
    inputStep,
    errKill,
    cancelledKill,
    crossConvKill,
    endTurn,
  ]);
  assert.deepEqual(
    keptBoth.map((t) => t.id),
    ['conv-1/task-131', 'conv-1/task-140']
  );
  const longLiveAct = extractLiveActivity([preRestart, longTask, endTurn], true);
  assert.equal(longLiveAct.actionKey, 'background_task');
  assert.equal(longLiveAct.detail, 'Build project artifact');

  // 2. Partial kill via completed default_api:manage_task removes conv-1/task-131 while preserving conv-1/task-140
  const kill131 = makeManageTaskStep(257, 'kill', 'conv-1/task-131', '2026-12-14T03:00:00Z', {
    completedAt: '2026-12-14T03:00:01Z',
    toolName: 'default_api:manage_task',
  });
  const afterPartialKill = extractActiveBackgroundTasks([
    preRestart,
    longTask,
    concurrentTask,
    kill131,
    endTurn,
  ]);
  assert.deepEqual(
    afterPartialKill.map((t) => t.id),
    ['conv-1/task-140']
  );

  // 3. Session-local short TaskId & Action="cancel" also reconcile safely, and post-task restart clears earlier tasks while keeping tasks started after restart
  const cancelShort140 = makeManageTaskStep(260, 'cancel', 'task-140', '2026-12-14T03:05:00Z');
  assert.deepEqual(
    extractActiveBackgroundTasks([preRestart, longTask, concurrentTask, kill131, cancelShort140]),
    []
  );

  const postRestart = makeRestartNotice(300, '2026-12-14T04:00:00Z');
  const postRestartNewTask = makeBgTaskStep(
    310,
    'conv-1/task-310',
    'Fresh post-restart task',
    '2026-12-14T04:01:00Z',
    '2026-12-14T04:01:05Z'
  );
  const afterRestart = extractActiveBackgroundTasks([
    preRestart,
    longTask,
    concurrentTask,
    postRestart,
    postRestartNewTask,
  ]);
  assert.deepEqual(
    afterRestart.map((t) => t.id),
    ['conv-1/task-310']
  );

  // 4. Unprefixed session-local ID cannot collide across different cascadeIds; toolCall.status failure/pending is ignored
  const unprefixedTask = makeBgTaskStep(400, 'task-400', 'Unprefixed local build', '2026-12-14T05:00:00Z');
  const foreignUnprefixedKill = makeManageTaskStep(401, 'kill', 'task-400', '2026-12-14T05:01:00Z', {
    cascadeId: 'conv-other',
  });
  const pendingTcStatusKill = {
    idx: 402,
    type: 'CORTEX_STEP_TYPE_GENERIC',
    status: 'CORTEX_STEP_STATUS_DONE',
    metadata: {
      createdAt: '2026-12-14T05:02:00Z',
      completedAt: '2026-12-14T05:02:01Z',
      sourceTrajectoryStepInfo: { stepIndex: 402, cascadeId: 'conv-1' },
      toolCall: {
        name: 'manage_task',
        status: 'TOOL_CALL_STATUS_ERROR',
        argumentsJson: JSON.stringify({ Action: 'kill', TaskId: 'task-400' }),
      },
    },
  };
  const runningTcStatusKill = {
    ...pendingTcStatusKill,
    idx: 403,
    metadata: {
      ...pendingTcStatusKill.metadata,
      toolCall: { ...pendingTcStatusKill.metadata.toolCall, status: 'TOOL_CALL_STATUS_RUNNING' },
    },
  };
  assert.deepEqual(
    extractActiveBackgroundTasks([unprefixedTask, foreignUnprefixedKill, pendingTcStatusKill, runningTcStatusKill]).map(
      (t) => t.id
    ),
    ['task-400']
  );
  const sameOriginUnprefixedKill = makeManageTaskStep(404, 'kill', 'task-400', '2026-12-14T05:03:00Z', {
    cascadeId: 'conv-1',
  });
  assert.deepEqual(extractActiveBackgroundTasks([unprefixedTask, sameOriginUnprefixedKill]), []);

  // 5. Sub-millisecond ISO comparison stays consistent across movedToBackgroundAt and createdAt
  const subMsTask = {
    idx: 500,
    type: 'CORTEX_STEP_TYPE_RUN_COMMAND',
    status: 'CORTEX_STEP_STATUS_RUNNING',
    metadata: {
      sourceTrajectoryStepInfo: { stepIndex: 500, cascadeId: 'conv-1' },
      toolCall: { name: 'run_command', argumentsJson: JSON.stringify({ toolSummary: 'Sub-ms build' }) },
    },
    taskDetails: {
      id: 'conv-1/task-500',
      title: 'Sub-ms build',
      movedToBackgroundAt: '2026-12-14T06:00:00.001600Z',
    },
  };
  const subMsPreRestart = makeRestartNotice(501, '2026-12-14T06:00:00.001200Z');
  assert.deepEqual(
    extractActiveBackgroundTasks([subMsTask, subMsPreRestart]).map((t) => t.id),
    ['conv-1/task-500']
  );
  const subMsPostKill = makeManageTaskStep(499, 'kill', 'conv-1/task-500', '2026-12-14T06:00:00.001900Z');
  assert.deepEqual(extractActiveBackgroundTasks([subMsTask, subMsPostKill]), []);

  // 6. Antigravity 2.x "subagents and background tasks" restart notice reconciles, while non-system SYSTEM_MESSAGE task/subagent outputs quoting the notice do NOT suppress
  const task600 = makeBgTaskStep(600, 'conv-1/task-600', 'Compile release', '2026-12-14T07:00:00Z');
  const taskOutputQuotingRestart = {
    idx: 601,
    type: 'CORTEX_STEP_TYPE_SYSTEM_MESSAGE',
    status: 'CORTEX_STEP_STATUS_DONE',
    metadata: {
      createdAt: '2026-12-14T07:01:00Z',
      sourceTrajectoryStepInfo: { stepIndex: 601, cascadeId: 'conv-1' },
    },
    systemMessage: {
      message:
        '[Message] timestamp=2026-12-14T07:01:00Z sender=conv-1/task-599 priority=MESSAGE_PRIORITY_HIGH content=Task id "conv-1/task-599" finished with result:\n[Notice] All your subagents and background tasks have been stopped due to server restart.',
    },
  };
  const subagentQuotingRestart = {
    idx: 602,
    type: 'CORTEX_STEP_TYPE_SYSTEM_MESSAGE',
    status: 'CORTEX_STEP_STATUS_DONE',
    metadata: {
      createdAt: '2026-12-14T07:02:00Z',
      sourceTrajectoryStepInfo: { stepIndex: 602, cascadeId: 'conv-1' },
    },
    systemMessage: {
      message:
        '[Message] timestamp=2026-12-14T07:02:00Z sender=aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee priority=MESSAGE_PRIORITY_HIGH content=Quoted: sender=system content=[Notice] All your background tasks have been stopped due to server restart.',
    },
  };
  assert.deepEqual(
    extractActiveBackgroundTasks([task600, taskOutputQuotingRestart, subagentQuotingRestart]).map((t) => t.id),
    ['conv-1/task-600']
  );

  const subagentsAndBgRestart = {
    idx: 603,
    type: 'CORTEX_STEP_TYPE_SYSTEM_MESSAGE',
    status: 'CORTEX_STEP_STATUS_DONE',
    metadata: {
      createdAt: '2026-12-14T07:03:00Z',
      sourceTrajectoryStepInfo: { stepIndex: 603, cascadeId: 'conv-1' },
    },
    systemMessage: {
      message:
        '[Message] timestamp=2026-12-14T07:03:00Z sender=system priority=MESSAGE_PRIORITY_LOW content=[Notice] All your subagents and background tasks have been stopped due to server restart. If you want a subagent to continue working, it needs to be revived.',
    },
  };
  const taskAfterCombinedRestart = makeBgTaskStep(604, 'conv-1/task-604', 'Post-restart task', '2026-12-14T07:04:00Z');
  assert.deepEqual(
    extractActiveBackgroundTasks([task600, subagentsAndBgRestart, taskAfterCombinedRestart]).map((t) => t.id),
    ['conv-1/task-604']
  );

  // 7. Symmetric match: unprefixed local candidate is killed by same-origin prefixed TaskId, but NOT by another conversation's prefixed TaskId
  const foreignPrefixedKill = makeManageTaskStep(405, 'kill', 'conv-2/task-400', '2026-12-14T05:04:00Z', {
    cascadeId: 'conv-1',
  });
  assert.deepEqual(
    extractActiveBackgroundTasks([unprefixedTask, foreignPrefixedKill]).map((t) => t.id),
    ['task-400']
  );
  const sameOriginPrefixedKill = makeManageTaskStep(406, 'kill', 'conv-1/task-400', '2026-12-14T05:05:00Z', {
    cascadeId: 'conv-1',
  });
  assert.deepEqual(extractActiveBackgroundTasks([unprefixedTask, sameOriginPrefixedKill]), []);
});
