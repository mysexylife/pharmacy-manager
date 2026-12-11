import {
  h, api, errorBox, guard, submit, field, moneyField, formatDate, toast, pageHead,
} from './lib.js';
import { importCard } from './import.js';
import { getTheme, setTheme } from './theme.js';

// 설정: 비밀번호, 기준값, 백업·엑셀 내보내기, 휴지통.
export function settingsView() {
  const err = errorBox();
  const trashBox = h('div');
  const settingsForm = h('form', { class: 'row' });

  const loadTrash = guard(err, async () => {
    const items = await api('GET', '/api/trash');
    trashBox.replaceChildren(items.length === 0
      ? h('p', { class: 'muted' }, '휴지통이 비어 있습니다.')
      : h('table', {},
        h('thead', {}, h('tr', {}, ['내용', '날짜', '삭제한 날', ''].map((t) => h('th', {}, t)))),
        h('tbody', {}, items.map((t) => h('tr', {},
          h('td', { 'data-label': '내용' }, t.label),
          h('td', { 'data-label': '날짜' }, formatDate(t.date.slice(0, 10))),
          h('td', { 'data-label': '삭제한 날' }, formatDate(t.deleted_at.slice(0, 10))),
          h('td', {}, h('button', { type: 'button', class: 'btn ghost small', onclick: guard(err, async () => {
            await api('POST', '/api/trash/restore', { table: t.table, id: t.id });
            toast('되살렸어요');
            await loadTrash();
          }) }, '되살리기')))))));
  });

  // 백업 현황: 서버 안 자동 백업(최근 날짜·개수)과, GitHub 같은 외부 자동 백업이 마지막으로 받아 간 시각
  const backupBox = h('div', { class: 'backupstatus' });
  const dateTime = (iso) => {
    const kst = new Date(new Date(iso).getTime() + 9 * 3600 * 1000).toISOString();
    return `${formatDate(kst.slice(0, 10))} ${kst.slice(11, 16)}`;
  };
  const loadBackup = guard(err, async () => {
    const b = await api('GET', '/api/backup/status');
    const days = b.lastExport ? Math.floor((Date.now() - new Date(b.lastExport).getTime()) / 86400000) : null;
    backupBox.replaceChildren(
      h('ul', { class: 'notes' },
        h('li', {}, b.auto
          ? `서버 자동 백업: 매일 만들어 최근 ${b.auto.keep}개를 보관해요 (지금 ${b.auto.count}개${b.auto.latest ? `, 마지막 ${formatDate(b.auto.latest)}` : ''})`
          : '서버 자동 백업: 꺼져 있어요'),
        h('li', {}, !b.externalEnabled
          ? 'GitHub 자동 보관: 아직 연결되지 않았어요 (docs/BACKUP.md 참고)'
          : b.lastExport
            ? `GitHub 자동 보관: 마지막으로 받아 간 때 ${dateTime(b.lastExport)}${days >= 2 ? ` — ${days}일째 받아 가지 않았어요. GitHub의 Actions 탭을 확인하세요` : ''}`
            : 'GitHub 자동 보관: 연결됨, 아직 받아 간 적은 없어요')));
  });

  const loadSettings = guard(err, async () => {
    const s = await api('GET', '/api/settings');
    settingsForm.replaceChildren(
      moneyField('연체 기준(일)', 'overdue_days', { value: String(s.overdue_days), required: true }),
      moneyField('예상 결제금액 내림 단위(원)', 'round_unit', { value: String(s.round_unit), required: true }),
      h('p', { class: 'muted small' }, '결제 대상 금액을 이 단위로 내림합니다. 100000이면 10만원 단위, 0이면 내림하지 않습니다. 제약회사별 회전 개월 수는 제약회사 장부 화면 위쪽에서 바꿉니다.'),
      h('button', { class: 'btn', type: 'submit' }, '저장'));
  });
  settingsForm.addEventListener('submit', submit(err, async (fd) => {
    await api('PUT', '/api/settings', Object.fromEntries(fd));
    toast('저장했어요');
  }));

  loadTrash();
  loadSettings();
  loadBackup();
  return h('div', {}, pageHead('설정'), err,
    h('div', { class: 'card' }, h('h2', {}, '화면 모드'),
      h('p', { class: 'muted' }, '이 기기에서만 적용됩니다. 기본은 밝은 화면입니다.'),
      h('div', { class: 'row' }, [['light', '밝게'], ['dark', '어둡게']].map(([id, label]) => h('button', {
        type: 'button', class: `btn ${getTheme() === id ? '' : 'ghost'}`, 'aria-pressed': String(getTheme() === id),
        onclick: (e) => { setTheme(id); for (const b of e.target.parentElement.children) { b.classList.toggle('ghost', b !== e.target); b.setAttribute('aria-pressed', String(b === e.target)); } },
      }, label)))),
    h('div', { class: 'card' }, h('h2', {}, '기준값'), settingsForm),
    h('div', { class: 'card' }, h('h2', {}, '백업과 엑셀 내보내기'),
      h('p', { class: 'muted' }, '백업 파일에는 모든 장부와 환자 정보가 들어 있습니다. 안전한 곳에 보관하세요.'),
      backupBox,
      h('div', { class: 'row' },
        h('a', { class: 'btn', href: '/api/backup' }, '백업 파일 받기'),
        h('a', { class: 'btn ghost', href: '/api/export/vendors.csv' }, '제약회사 장부(엑셀)'),
        h('a', { class: 'btn ghost', href: '/api/export/hospitals.csv' }, '병원 외상(엑셀)'),
        h('a', { class: 'btn ghost', href: '/api/export/credits.csv' }, '환자 외상(엑셀)'))),
    importCard(),
    h('div', { class: 'card' }, h('h2', {}, '비밀번호 바꾸기'),
      h('form', { class: 'row', onsubmit: submit(err, async (fd, form) => {
        await api('POST', '/api/password', Object.fromEntries(fd));
        form.reset();
        toast('바꿨어요. 다른 기기는 다시 로그인해야 해요');
      }) },
      h('label', { class: 'f' }, '현재 비밀번호', h('input', { name: 'current', type: 'password', required: true, autocomplete: 'current-password' })),
      h('label', { class: 'f' }, '새 비밀번호 (10자 이상)', h('input', { name: 'next', type: 'password', required: true, minLength: 10, autocomplete: 'new-password' })),
      h('button', { class: 'btn', type: 'submit' }, '바꾸기'))),
    h('div', { class: 'card' }, h('h2', {}, '휴지통'),
      h('p', { class: 'muted' }, '삭제한 내역은 30일 동안 여기서 되살릴 수 있습니다.'), trashBox));
}
