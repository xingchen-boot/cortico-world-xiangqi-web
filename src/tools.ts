import type { ToolSpec } from 'cortico/core/types.ts';

export const XIANGQI_TOOL_DECLS: ToolSpec[] = [
  {
    name: 'xiangqi_start',
    tags: ['act'],
    description: '新开一盘或创建房间时调用。工具用自己的象棋窗口完成：首页点创建房间，不点对战，然后自己走子。建好后把回执里的房间链接用纯文本发给对方，不要念出来，不要只在气泡里说，不要改用鼠标。',
    parameters: {
      type: 'object',
      properties: {
        level: { type: 'string', description: '初级、中级或高级。页面上已经选好就不要填。' },
        side: { type: 'string' },
        to: { type: 'string', description: '把房间链接发给哪个会话的标识；空了就只在气泡里说一句。' },
      },
      required: [],
    },
  },
  {
    name: 'xiangqi_look',
    tags: ['read'],
    description: '终局或停下来之后看输赢。先按棋面有没有子可走判断，并附上窗口截图。正在下的时候不要调用。',
    parameters: { type: 'object', properties: {}, required: [] },
  },
  {
    name: 'xiangqi_review',
    tags: ['read'],
    description: '要复盘时调用。读已经记下的棋谱，不看窗口。窗口断了也用这个，不要说看不到。query 空着是最近一盘。要找以前某一盘，query 写时间、执红执黑、输赢或着法里有的字。',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '要找的旧对局。空着就复盘最近一盘。' },
      },
      required: [],
    },
  },
  {
    name: 'xiangqi_move',
    tags: ['act'],
    description: '对局开了程序会自己接上走，不用为了走子来调用。只有程序没在下、使用者明确说接手时才调用。不要另建房间，不要用鼠标点棋盘。',
    parameters: { type: 'object', properties: {}, required: [] },
  },
];
