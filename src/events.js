// 開催の一覧。開催が決まるたびに1行ずつ足していく。
// key は Stripe の商品名に含まれる文字（例：WINE CONNECTION SENDAI 2027.01 (MAN) → 'SENDAI 2027.01'）
export const EVENTS = [
  {
    key: 'SENDAI 2027.01',
    label: '仙台 2027.01',
    title: 'SENDAI 2027.01',
    date: '2027.01.◯（土）',
    time: '受付 ◯:◯／開始 ◯:◯',
    venue: '［会場名］',
  },
];
