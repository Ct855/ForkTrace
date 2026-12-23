import * as v from "vscode";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { ForkTrace, NodeInfo } from "../../core/src/index.js";
type Status = ReturnType<ForkTrace["status"]>;
type Lesson = Status["lessons"][number];
type Entry = NodeInfo | Lesson | string;
export function activate(ctx: v.ExtensionContext) {
  const event = new v.EventEmitter<void>();
  const status = v.window.createStatusBarItem(v.StatusBarAlignment.Left, 10);
  status.command = "forktrace.snap";
  let s: Status | undefined,
    message = "通过视图菜单初始化快照";
  const tree = v.window.createTreeView<Entry>("forktrace.history", {
    treeDataProvider: {
      onDidChangeTreeData: event.event,
      getChildren: () =>
        s
          ? [...s.lessons.filter((l) => l.active), ...s.nodes.slice().reverse()]
          : [message],
      getTreeItem(e) {
        if (typeof e === "string") return new v.TreeItem(e);
        const node = "sha" in e;
        const row = new v.TreeItem(node ? e.label : e.reason);
        row.description = node ? e.branch + " · " + e.id.slice(0, 7) : "教训";
        row.tooltip = node ? e.id + " ← " + (e.parent || "root") : e.reason;
        row.contextValue = node ? "node" : "lesson";
        row.iconPath = new v.ThemeIcon(
          !node
            ? "lightbulb"
            : e.id === s?.current
              ? "target"
              : e.kind === "safety"
                ? "shield"
                : e.kind === "pick"
                  ? "git-pull-request"
                  : "git-commit",
        );
        return row;
      },
    },
  });
  ctx.subscriptions.push(tree, event, status);
  function workspace() {
    const folders = v.workspace.workspaceFolders;
    if (
      !v.workspace.isTrusted ||
      folders?.length !== 1 ||
      folders[0].uri.scheme !== "file"
    )
      throw Error("请选择单个受信任的本地项目");
    return folders[0].uri.fsPath;
  }
  async function call(...args: string[]) {
    const { stdout } = await promisify(execFile)(
      "node",
      [ctx.asAbsolutePath("out/cli.cjs"), "-w", workspace(), ...args],
      {
        windowsHide: true,
        maxBuffer: 32 * 1024 * 1024,
        cwd: ctx.extensionPath,
      },
    );
    return args[0] === "diff" ? stdout : JSON.parse(stdout);
  }
  function saved() {
    if (
      v.workspace.textDocuments.some(
        (d) => d.isDirty && d.uri.scheme === "file",
      )
    )
      throw Error("请先保存编辑器中的变更");
  }
  async function refresh() {
    try {
      s = (await call("status")) as Status;
      status.text =
        "$(git-branch) ForkTrace: " +
        s.branch +
        " · " +
        s.lessons.filter((l) => l.active).length +
        " 条教训";
      status.show();
    } catch (e) {
      s = undefined;
      status.hide();
      message = String(e).includes("先 init")
        ? "通过视图菜单初始化快照"
        : String(e).slice(-200);
    }
    event.fire();
  }
  function cmd(k: string, fn: (e: any) => Promise<unknown>) {
    ctx.subscriptions.push(
      v.commands.registerCommand("forktrace." + k, async (e) => {
        try {
          await fn(e);
        } catch (error) {
          v.window.showErrorMessage(String(error).slice(-800));
        } finally {
          await refresh();
        }
      }),
    );
  }
  async function select(e?: NodeInfo) {
    if (e) return e;
    const pick = await v.window.showQuickPick(
      s?.nodes
        .slice()
        .reverse()
        .map((n) => ({
          label: n.label,
          description: n.branch + " · " + n.id,
          node: n,
        })) ?? [],
    );
    return pick?.node;
  }
  async function apply(...args: string[]) {
    saved();
    const preview = (await call(...args)) as ReturnType<ForkTrace["preview"]>;
    if (preview.conflicts.length)
      throw Error("存在冲突，未写入 " + preview.conflicts.join(", "));
    const plan = preview.changes
      .map((c) => (!c.after ? "删除 " : !c.before ? "新增 " : "修改 ") + c.path)
      .join("\n");
    const ok = await v.window.showWarningMessage(
      "将切换到 " +
        preview.branch +
        "，影响 " +
        preview.changes.length +
        " 个文件",
      { modal: true, detail: plan || "文件内容无变化" },
      "应用变更",
    );
    if (ok) {
      saved();
      await call(...args, "--apply", preview.token);
    }
  }
  cmd("refresh", async () => {});
  cmd("init", async () => {
    saved();
    await call("init");
  });
  cmd("snap", async () => {
    const label = await v.window.showInputBox({ prompt: "快照名称" });
    if (label) {
      saved();
      await call("snap", label);
    }
  });
  cmd("undo", () => apply("undo"));
  cmd("dismiss", async (e?: Lesson) => {
    if (e) await call("lessons", "dismiss", e.id);
  });
  for (const k of ["rollback", "branch", "pick", "checkout", "diff"]) {
    cmd(k, async (e) => {
      const n = await select(e);
      if (!n || !s) return;
      if (k === "diff") {
        const content = await call("diff", n.id, s.current);
        await v.window.showTextDocument(
          await v.workspace.openTextDocument({ language: "diff", content }),
        );
      } else if (k === "checkout") await apply(k, n.id);
      else if (k === "rollback") {
        const reason = await v.window.showInputBox({
          prompt: "失败现象或经验（留空跳过记录）",
        });
        if (reason !== undefined) await apply(k, n.id, "--reason", reason);
      } else if (k === "branch") {
        const name = await v.window.showInputBox({ prompt: "新分支名称" });
        if (name) await apply(k, name, n.id);
      } else {
        const file = await v.window.showInputBox({
          prompt: "来源节点修改的相对文件路径，使用 / 分隔",
        });
        if (file) await apply("cherry-pick", n.id, file);
      }
    });
  }
  void refresh();
}
