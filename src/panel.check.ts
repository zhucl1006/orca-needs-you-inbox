import { defineCheck } from 'orca/testing'
import { STORAGE_KEY_CACHED, type InboxSnapshot } from './protocol.ts'

const NOW = 1_700_000_000_000

const emptySnapshot: InboxSnapshot = {
  items: [],
  activePipelines: [],
  lastSyncedAt: NOW,
  pollError: null,
  partialWarnings: [],
  pollIntervalSeconds: 15,
  notificationsEnabled: true
}

const dualZoneSnapshot: InboxSnapshot = {
  items: [
    {
      uid: 'item-demo-1',
      number: 101,
      botId: 'bot-release',
      botName: 'release-bot',
      chatId: '00000000-0000-4000-8000-000000000101',
      taskKey: 'PROJ-101',
      title: '确认发布 Staging 环境构建包',
      context: 'CI 已通过全部单元测试与类型检查，等待 Owner 确认目标环境。',
      questions: [
        {
          prompt: '请选择下一步发布动作',
          recommended: 0,
          multi: false,
          options: [
            { label: '发布到 Staging', detail: '低风险：仅更新预发环境并运行冒烟测试' },
            { label: '暂缓发布', detail: '保持当前版本，等待下一轮变更合并' }
          ]
        }
      ],
      externalLinks: [
        { label: 'PR #42', url: 'https://github.com/example/demo-repo/pull/42', kind: 'pr' }
      ],
      relayChain: [
        {
          nodeId: 'origin:0',
          roleKind: 'owner',
          botId: null,
          displayName: '你',
          visualState: 'completed',
          round: 1,
          chatId: null,
          chatAvailable: false,
          handedOffAt: NOW - 900_000,
          handoffSummary: '发起 Staging 发布需求',
          links: []
        },
        {
          nodeId: 'bot-pm:1',
          roleKind: 'bot',
          botId: 'bot-pm',
          displayName: 'pm-bot',
          visualState: 'completed',
          round: 1,
          chatId: '00000000-0000-4000-8000-000000000201',
          chatAvailable: true,
          handedOffAt: NOW - 600_000,
          handoffSummary: '拆解发布清单并转交 dev-bot',
          links: []
        },
        {
          nodeId: 'bot-dev:2',
          roleKind: 'bot',
          botId: 'bot-dev',
          displayName: 'dev-bot',
          visualState: 'completed',
          round: 1,
          chatId: '00000000-0000-4000-8000-000000000202',
          chatAvailable: true,
          handedOffAt: NOW - 300_000,
          handoffSummary: '完成构建与校验，转交 release-bot',
          links: [{ label: 'PR #42', url: 'https://github.com/example/demo-repo/pull/42', kind: 'pr' }]
        },
        {
          nodeId: 'bot-release:3',
          roleKind: 'bot',
          botId: 'bot-release',
          displayName: 'release-bot',
          visualState: 'active',
          round: 1,
          chatId: '00000000-0000-4000-8000-000000000101',
          chatAvailable: true,
          handedOffAt: NOW - 120_000,
          handoffSummary: '已就绪 Staging 发布，等待你拍板',
          links: []
        },
        {
          nodeId: 'wait:4',
          roleKind: 'owner',
          botId: null,
          displayName: '等你拍板',
          visualState: 'waiting_owner',
          round: 1,
          chatId: null,
          chatAvailable: false,
          handedOffAt: NOW - 120_000,
          handoffSummary: null,
          links: []
        }
      ],
      version: 2,
      askEventId: 'e12',
      askedAt: NOW - 120_000,
      updatedAt: NOW - 120_000,
      staleReplyWarning: null
    }
  ],
  activePipelines: [
    {
      pipelineKey: 'task:PROJ-88',
      taskKey: 'PROJ-88',
      title: '修复并发回调幂等索引并补充回归测试',
      status: 'worker_running',
      currentBotId: 'bot-dev',
      currentBotName: 'dev-bot',
      currentChatId: '00000000-0000-4000-8000-000000000301',
      itemNumber: 88,
      relayChain: [
        {
          nodeId: 'bot-pm:0',
          roleKind: 'bot',
          botId: 'bot-pm',
          displayName: 'pm-bot',
          visualState: 'completed',
          round: 1,
          chatId: '00000000-0000-4000-8000-000000000300',
          chatAvailable: true,
          handedOffAt: NOW - 720_000,
          handoffSummary: '派发并发竞态修复任务',
          links: []
        },
        {
          nodeId: 'bot-dev:1',
          roleKind: 'bot',
          botId: 'bot-dev',
          displayName: 'dev-bot',
          visualState: 'completed',
          round: 1,
          chatId: '00000000-0000-4000-8000-000000000301',
          chatAvailable: true,
          handedOffAt: NOW - 480_000,
          handoffSummary: '提交初次修复并转交 qa-bot',
          links: [{ label: 'Issue #88', url: 'https://github.com/example/demo-repo/issues/88', kind: 'issue' }]
        },
        {
          nodeId: 'bot-qa:2',
          roleKind: 'bot',
          botId: 'bot-qa',
          displayName: 'qa-bot',
          visualState: 'completed',
          round: 1,
          chatId: '00000000-0000-4000-8000-000000000302',
          chatAvailable: true,
          handedOffAt: NOW - 240_000,
          handoffSummary: '边界压测发现竞态问题，打回 dev-bot 返修',
          links: []
        },
        {
          nodeId: 'bot-dev:3',
          roleKind: 'bot',
          botId: 'bot-dev',
          displayName: 'dev-bot',
          visualState: 'active',
          round: 2,
          chatId: '00000000-0000-4000-8000-000000000301',
          chatAvailable: true,
          handedOffAt: NOW - 60_000,
          handoffSummary: '正在返修唯一索引与重试测试',
          links: []
        }
      ],
      workerPods: [
        {
          podId: 'term_demo_88',
          status: 'running',
          agentName: 'codex',
          branch: 'fix/proj-88',
          taskSummary: '正在补齐唯一索引迁移脚本与并发回归测试',
          startedAt: NOW - 180_000,
          terminalHandle: 'term_demo_88',
          worktreeId: 'id:demo-repo::/worktrees/proj-88',
          workspaceKind: 'worktree',
          hostId: 'local'
        }
      ],
      waitingNote: null,
      externalLinks: [
        { label: 'Issue #88', url: 'https://github.com/example/demo-repo/issues/88', kind: 'issue' }
      ],
      updatedAt: NOW - 60_000
    }
  ],
  lastSyncedAt: NOW,
  pollError: null,
  partialWarnings: [],
  pollIntervalSeconds: 15,
  notificationsEnabled: true
}

const partialDegradedSnapshot: InboxSnapshot = {
  items: dualZoneSnapshot.items,
  activePipelines: dualZoneSnapshot.activePipelines.map((pipe) => ({
    ...pipe,
    workerPods: []
  })),
  lastSyncedAt: NOW - 30_000,
  pollError: null,
  partialWarnings: ['worktree ps 获取失败，已隐藏 Worker 执行舱与本地工作区状态。'],
  pollIntervalSeconds: 15,
  notificationsEnabled: true
}

export default defineCheck({
  empty: {
    storage: {
      [STORAGE_KEY_CACHED]: emptySnapshot
    }
  },
  dualZone: {
    storage: {
      [STORAGE_KEY_CACHED]: dualZoneSnapshot
    }
  },
  partialDegraded: {
    storage: {
      [STORAGE_KEY_CACHED]: partialDegradedSnapshot
    }
  }
})
