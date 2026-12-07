// subagent 扩展：移植 pi-durable 官方示例 22-subagent-foreground
// （源码存档 ~/.pi/vendor/pi-durable/src/durable/test/examples/22-subagent-foreground.ts，语义逐条照抄）。
// 动机：复核会话的回源重算把大表工具输出全堆进主会话，鲸级 lane 冲过压缩线后摘要写不完（pilot-run-r6 六连灭）。
// 用法：verifier 用 subagent 工具把重算派给子对话——子上下文完全隔离，父会话只收回到的文字回执；
// 复核者自己规划派几个、每个算什么（任务书自包含），符合"agent 自己规划任务"的分工。
// 生产级语义（示例原注释）：replay:"safe" + requestId——崩溃重跑找到已建的 child 与已提交的 request，
// 不重派不双发；child 由 tool call 的 task 持有——abort 级联、调用结束以 child 完成为准；
// child 复制父会话 agent（model/思考档/工具/cwd），并摘除 subagent 工具防递归委派。
// 预算兜底链（评审 L10 登记）：子会话提交不登记独立 deadline（不经 submissionBudget），
// 运行期由父会话硬超时兜底（verifier 2h/分析岗 3h）；崩溃恢复时 armResumeTimeouts 扫普通任务、
// 按继承抬头反解契约时限补熔断。子会话静默挂死能否被父空闲看门狗捕获取决于引擎工具 slot
// 进度行为——未实跑验证，理解上限时以父硬超时为唯一确定上界。
import { AssistantEntry, configure, defineExtension, defineTool } from "@earendil-works/pi-durable";
import { Type } from "@earendil-works/pi-ai";

async function answerText(api, answer, callContext) {
  const entry = await api.commit((tx) => tx.entry(AssistantEntry, answer), callContext);
  const message = entry?.model?.[0];
  if (message === undefined) return "";
  return message.content.flatMap((c) => (c.type === "text" ? [c.text] : [])).join("");
}

export const Subagent = defineExtension({
  name: "subagent",
  tools: [
    defineTool({      name: "subagent",
      description: [
        "把自包含任务委派给子代理执行并取回其最终答复。子代理在独立会话中工作（上下文与本会话隔离），",
        "适合回源重算、大批量数据核对等重活——大文件读取与中间输出只留在子会话，不进入本会话。",
        "task 必须自包含：要读哪些文件（绝对/项目相对路径）、要重算/核对哪些数、结果表写到哪个路径、",
        "最终答复的格式（≤30 行：结论数字表 + 差异项 + 结果文件路径）。",
        "纪律：可并行委派多个子代理；子代理答复只作证据引用，判定与签署仍由你（委派者）负责。",
      ].join(""),
      parameters: Type.Object({
        task: Type.String({ description: "子代理任务书（自包含，见工具说明）" }),
      }),
      replay: "safe",
      execute: async ({ task }, api, callContext) => {
        const child = await api.commit(async (tx) => {
          const existing = (await tx.scanConversations({ ownerTaskId: api.taskId }, 1)).items[0];
          if (existing !== undefined) return existing.id;
          const created = await tx.createConversation({ ownership: { kind: "task", taskId: api.taskId } });
          await configure(tx, created.id, { extensions: { remove: [Subagent] } });
          return created.id;
        }, callContext);
        await api.details({ conversationId: child }, callContext);

        const handle = await api.conversation(child, callContext);
        if (handle === undefined) throw new Error(`Subagent: 子会话 ${child} 打开失败`);
        const request = { type: "input", content: task, requestId: `subagent:${api.taskId}` };
        const settled = await (await handle.submit(request, callContext)).wait(callContext);
        if (settled.status !== "done" || settled.type !== "input") {
          throw new Error(`Subagent failed: ${settled.status}`);
        }
        const text = await answerText(api, settled.answer, callContext);
        return { output: [{ type: "text", text }], details: { conversationId: child } };
      },
    }),
  ],
});

// agent.tools 显式清单按名字过滤（harness/agent.js filterTools：数组=按名精选）——
// 只把扩展装配进 extensions 而不把工具对象加进 tools 清单，工具会被过滤掉（冒烟实证）。
export const subagentTool = Subagent.tools[0];
