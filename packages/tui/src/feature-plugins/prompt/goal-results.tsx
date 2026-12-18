import { Plugin } from "@opencode/plugin/tui"
import { Goal } from "@opencode/schema/goal"
import { TextAttributes, type BoxRenderable, type ScrollBoxRenderable } from "@opentui/core"
import { createEffect, createMemo, createSignal, For, Show } from "solid-js"
import { useConfig } from "../../config"
import { Keymap } from "../../context/keymap"
import { useLocation } from "../../context/location"
import { useTheme } from "../../context/theme"
import { DIALOG_INSET, DialogBleed, DialogFooter, DialogHeader, DialogLayout, type DialogFooterAction } from "../../ui/dialog"
import { projectName } from "../../util/project"
import { getScrollAcceleration } from "../../util/scroll"
import { useTerminalDimensions } from "../../util/terminal-dimensions"
import { goalColor } from "./goal"

type BatchAction = "paused" | "resumed"
type ProjectInfo = { id: string; canonical: string; name?: string }
type GoalGroup = {
  projectID: string
  project?: ProjectInfo
  directory: string
  entries: Goal.Entry[]
}

const statusOrder = { active: 0, paused: 1, complete: 2 } as const

type GoalSection = { kind: "changed" | "other" | "met"; title: string; groups: GoalGroup[] }

export function groupGoalEntries(goals: readonly Goal.Entry[], projects: readonly ProjectInfo[]): GoalGroup[] {
  const projectsByID = new Map(projects.map((project) => [project.id, project]))
  const groups = new Map<string, GoalGroup>()
  for (const entry of goals) {
    const group = groups.get(entry.projectID) ?? {
      projectID: entry.projectID,
      project: projectsByID.get(entry.projectID),
      directory: String(projectsByID.get(entry.projectID)?.canonical ?? entry.location.directory),
      entries: [],
    }
    group.entries.push(entry)
    groups.set(entry.projectID, group)
  }
  return [...groups.values()]
    .map((group) => ({
      ...group,
      entries: group.entries.toSorted(
        (left, right) =>
          statusOrder[left.goal.status] - statusOrder[right.goal.status] || right.goal.updatedAt - left.goal.updatedAt,
      ),
    }))
    .toSorted((left, right) =>
      (projectName(left.project, left.directory) ?? left.directory).localeCompare(
        projectName(right.project, right.directory) ?? right.directory,
      ),
    )
}

export function groupGoalSections(
  goals: readonly Goal.Entry[],
  projects: readonly ProjectInfo[],
  changedIDs: readonly string[],
): GoalSection[] {
  const changed = new Set(changedIDs)
  const targets = {
    changed: [] as Goal.Entry[],
    other: [] as Goal.Entry[],
    met: [] as Goal.Entry[],
  }
  for (const entry of goals) {
    if (entry.goal.status === "complete") targets.met.push(entry)
    else if (changed.has(entry.goal.id)) targets.changed.push(entry)
    else targets.other.push(entry)
  }
  return [
    { kind: "changed" as const, title: "Changed", groups: groupGoalEntries(targets.changed, projects) },
    { kind: "other" as const, title: "Other non-met", groups: groupGoalEntries(targets.other, projects) },
    { kind: "met" as const, title: "Met", groups: groupGoalEntries(targets.met, projects) },
  ]
}

function statusLabel(goal: Goal.State) {
  if (goal.status === "paused") return "Paused"
  if (goal.status === "complete") return "Met"
  return "Active"
}

function countLabel(count: number, noun: string) {
  return `${count} ${noun}${count === 1 ? "" : "s"}`
}

export default Plugin.define({
  id: "opencode.goal.results",
  setup(context) {
    const rpc = context.client.rpc(Goal.Definition)

    const run = async (action: BatchAction, input?: string) => {
      if (input?.trim()) {
        context.ui.toast.show({ message: "This command takes no arguments.", variant: "warning" })
        return
      }
      try {
        const [result, projects] = await Promise.all([
          action === "paused" ? rpc.pauseAll({}) : rpc.resumeAll({}),
          context.client.project.list().catch(() => []),
        ])
        context.ui.dialog.show(() => (
          <GoalResultsDialog context={context} action={action} result={result} projects={projects} />
        ))
        context.ui.dialog.set({ size: "large", centered: true })
      } catch (cause) {
        context.ui.toast.show({
          title: "Failed to update goals",
          message: cause instanceof Error ? cause.message : String(cause),
          variant: "error",
        })
      }
    }

    context.keymap.layer(() => ({
      mode: "global",
      commands: [
        {
          id: "session.goal.pause-all",
          title: "Pause all goals",
          description: "Pause every non-met goal across sessions",
          group: "Session",
          palette: true,
          slash: { name: "goal-pause-all", arguments: true },
          run: (input) => run("paused", input),
        },
        {
          id: "session.goal.resume-all",
          title: "Resume all paused goals",
          description: "Resume every non-met goal across sessions",
          group: "Session",
          palette: true,
          slash: { name: "goal-resume-all", arguments: true },
          run: (input) => run("resumed", input),
        },
      ],
    }))
  },
})

function GoalResultsDialog(props: {
  context: Plugin.Context
  action: BatchAction
  result: Goal.BatchResult
  projects: readonly ProjectInfo[]
}) {
  const theme = useTheme().surface("dialog")
  const config = useConfig().data
  const dimensions = useTerminalDimensions()
  const location = useLocation()
  const maxHeight = createMemo(() =>
    Math.max(
      6,
      Math.min(Math.floor(dimensions().height * 0.6), dimensions().height - Math.ceil(dimensions().height / 4) - 8),
    ),
  )
  const [selected, setSelected] = createSignal(0)
  const [scroll, setScroll] = createSignal<ScrollBoxRenderable>()
  const rowNodes = new Map<number, BoxRenderable>()
  const sections = createMemo(() => groupGoalSections(props.result.goals, props.projects, props.result.changed))
  const rows = createMemo(() => sections().flatMap((section) => section.groups.flatMap((group) => group.entries)))
  const changed = createMemo(() => new Set(props.result.changed))
  const command = () => (props.action === "paused" ? "/goal-pause-all" : "/goal-resume-all")
  const headline = () => {
    if (props.result.changed.length > 0)
      return `${props.action === "paused" ? "Paused" : "Resumed"} ${countLabel(props.result.changed.length, "goal")}`
    return props.action === "paused" ? "No active goals to pause" : "No paused goals to resume"
  }
  const counts = () => {
    const goals = props.result.goals
    return [
      countLabel(goals.length, "goal"),
      countLabel(goals.filter((entry) => entry.goal.status === "active").length, "active"),
      countLabel(goals.filter((entry) => entry.goal.status === "paused").length, "paused"),
      countLabel(goals.filter((entry) => entry.goal.status === "complete").length, "met"),
    ].join(" · ")
  }
  const move = (delta: number) => {
    const count = rows().length
    if (count === 0) return
    setSelected((current) => Math.max(0, Math.min(count - 1, current + delta)))
  }
  const open = (entry: Goal.Entry) => {
    location.set({
      directory: entry.location.directory,
      ...(entry.location.workspaceID === undefined ? {} : { workspaceID: entry.location.workspaceID }),
    })
    props.context.ui.router.navigate({ type: "session", sessionID: entry.sessionID })
  }
  const openSelected = () => {
    const entry = rows()[selected()]
    if (entry) open(entry)
  }
  const rowIndex = (entry: Goal.Entry) => rows().indexOf(entry)
  const setRowNode = (index: number) => (node: BoxRenderable | undefined) => {
    if (node) rowNodes.set(index, node)
    else rowNodes.delete(index)
  }
  createEffect(() => {
    const node = rowNodes.get(selected())
    const view = scroll()
    if (node && view && !view.isDestroyed) view.scrollChildIntoView(node, { align: "nearest" })
  })

  Keymap.createLayer(() => ({
    mode: "modal",
    commands: [
      ...["up", "k"].map((bind) => ({
        bind,
        title: "Previous goal",
        group: "Dialog",
        run: () => move(-1),
      })),
      ...["down", "j"].map((bind) => ({
        bind,
        title: "Next goal",
        group: "Dialog",
        run: () => move(1),
      })),
      { bind: "return", title: "Open session", group: "Dialog", run: openSelected },
      { bind: "home", title: "First goal", group: "Dialog", run: () => setSelected(0) },
      {
        bind: "end",
        title: "Last goal",
        group: "Dialog",
        run: () => setSelected(Math.max(0, rows().length - 1)),
      },
    ],
  }))

  const actions: DialogFooterAction[] = [
    { title: "select", key: "↑/↓" },
    { title: "open", key: "enter", onTrigger: openSelected },
    { title: "close", key: "esc" },
  ]
  const sectionColor = (kind: GoalSection["kind"]) =>
    kind === "changed"
      ? theme.text.feedback.info.base
      : kind === "met"
        ? theme.text.feedback.success.base
        : theme.text.muted
  const sectionCount = (section: GoalSection) =>
    section.groups.reduce((count, group) => count + group.entries.length, 0)

  return (
    <DialogLayout
      header={
        <DialogHeader
          gap={2}
          titleView={
            <text attributes={TextAttributes.BOLD} fg={theme.text.base} flexShrink={0}>
              {command()}
            </text>
          }
        >
          <text fg={props.result.changed.length > 0 ? theme.text.base : theme.text.muted} wrapMode="none" flexGrow={1} truncate>
            {headline()}
          </text>
        </DialogHeader>
      }
      footer={{ actions: { secondary: actions } }}
      legacyFooter={<DialogFooter actions={{ secondary: actions }} />}
    >
      <box paddingLeft={DIALOG_INSET} paddingRight={DIALOG_INSET} paddingBottom={1}>
        <text fg={theme.text.muted} wrapMode="none" truncate>
          {counts()}
        </text>
      </box>
      <DialogBleed>
        <scrollbox
          ref={setScroll}
          maxHeight={maxHeight()}
          contentOptions={{ minHeight: 0 }}
          backgroundColor={theme.background.raised.high}
          scrollbarOptions={{ visible: false }}
          scrollAcceleration={getScrollAcceleration(config)}
        >
          <box paddingLeft={DIALOG_INSET} paddingRight={DIALOG_INSET} paddingTop={1} paddingBottom={1} gap={1}>
            <Show when={rows().length > 0} fallback={<text fg={theme.text.muted}>No goals are set.</text>}>
              <For each={sections()}>
                {(section) => (
                  <Show when={section.groups.length > 0}>
                    <box flexDirection="column" gap={0}>
                      <text fg={sectionColor(section.kind)} attributes={TextAttributes.BOLD} wrapMode="none">
                        {section.title} ({sectionCount(section)})
                      </text>
                      <For each={section.groups}>
                        {(group) => (
                          <box flexDirection="column" gap={0}>
                            <text fg={theme.text.muted} attributes={TextAttributes.BOLD} wrapMode="none" truncate>
                              {projectName(group.project, group.directory)}
                            </text>
                            <For each={group.entries}>
                              {(entry) => {
                                const index = rowIndex(entry)
                                const active = () => selected() === index
                                const isChanged = () => changed().has(entry.goal.id)
                                return (
                                  <box
                                    ref={setRowNode(index)}
                                    flexDirection="column"
                                    paddingLeft={1}
                                    paddingRight={1}
                                    backgroundColor={active() ? theme.background.raised.base : undefined}
                                    onMouseUp={() => {
                                      setSelected(index)
                                      open(entry)
                                    }}
                                  >
                                    <box flexDirection="row" gap={1}>
                                      <text fg={active() ? theme.text.base : theme.text.muted} width={1}>
                                        {active() ? "▸" : " "}
                                      </text>
                                      <text fg={goalColor(theme, entry.goal)} wrapMode="none">
                                        {statusLabel(entry.goal)}
                                      </text>
                                      <text fg={theme.text.base} wrapMode="none" flexGrow={1} truncate>
                                        {entry.sessionTitle}
                                      </text>
                                      <Show when={isChanged()}>
                                        <text fg={theme.text.feedback.info.base} wrapMode="none">
                                          changed
                                        </text>
                                      </Show>
                                    </box>
                                    <box paddingLeft={2}>
                                      <text fg={theme.text.muted} wrapMode="word">
                                        {entry.goal.objective}
                                      </text>
                                    </box>
                                    <Show when={entry.goal.reason}>
                                      {(reason) => (
                                        <box paddingLeft={2}>
                                          <text fg={theme.text.muted} wrapMode="word">
                                            {reason()}
                                          </text>
                                        </box>
                                      )}
                                    </Show>
                                  </box>
                                )
                              }}
                            </For>
                          </box>
                        )}
                      </For>
                    </box>
                  </Show>
                )}
              </For>
            </Show>
          </box>
        </scrollbox>
      </DialogBleed>
    </DialogLayout>
  )
}
