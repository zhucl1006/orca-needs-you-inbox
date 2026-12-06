import { defineCheck } from 'orca/testing'
import { STORAGE_KEY_CACHED, type InboxSnapshot } from './protocol.ts'

const NOW = 1_700_000_000_000

const emptySnapshot: InboxSnapshot = {
  items: [],
  lastSyncedAt: NOW,
  pollError: null,
  pollIntervalSeconds: 15,
  notificationsEnabled: true
}

const pendingSnapshot: InboxSnapshot = {
  items: [
    {
      uid: 'item-demo-1',
      number: 101,
      botId: 'bot-release',
      botName: 'release-bot',
      chatId: '00000000-0000-4000-8000-000000000101',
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
      version: 2,
      askEventId: 'e12',
      askedAt: NOW - 120_000,
      updatedAt: NOW - 120_000,
      staleReplyWarning: null
    },
    {
      uid: 'item-demo-2',
      number: 102,
      botId: 'bot-qa',
      botName: 'qa-bot',
      chatId: '00000000-0000-4000-8000-000000000102',
      title: '确认回归测试覆盖范围',
      context:
        '本次改动涉及插件设置热更新、状态栏计数刷新与桌面通知去重。'.repeat(8),
      questions: [
        {
          prompt: '勾选本轮需额外执行的安全门禁',
          multi: true,
          recommended: 0,
          options: [
            { label: '脱敏扫描', detail: '检查代码与文档中是否存在敏感信息' },
            { label: '离线单测', detail: '验证无外网依赖下的确定性测试' }
          ]
        }
      ],
      externalLinks: [],
      version: 1,
      askEventId: 'e5',
      askedAt: NOW - 300_000,
      updatedAt: NOW - 300_000,
      staleReplyWarning: null
    }
  ],
  lastSyncedAt: NOW,
  pollError: null,
  pollIntervalSeconds: 15,
  notificationsEnabled: true
}

const pollErrorSnapshot: InboxSnapshot = {
  items: [pendingSnapshot.items[0]],
  lastSyncedAt: NOW - 30_000,
  pollError: '部分 Bot 轮询失败：qa-bot: 调用 orca CLI 超时或已取消。',
  pollIntervalSeconds: 15,
  notificationsEnabled: true
}

export default defineCheck({
  empty: {
    storage: {
      [STORAGE_KEY_CACHED]: emptySnapshot
    }
  },
  pending: {
    storage: {
      [STORAGE_KEY_CACHED]: pendingSnapshot
    }
  },
  pollError: {
    storage: {
      [STORAGE_KEY_CACHED]: pollErrorSnapshot
    }
  }
})
