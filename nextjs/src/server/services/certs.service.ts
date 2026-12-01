import { z } from 'zod';
import { db, type Executor } from '@/db';
import { certsRepo } from '@/server/repositories/certs.repo';
import { certUpsertSchema, certUpdateSchema, cleanCertFields, isCertSettled, poverkaPaymentSchema, payByClientSchema, commissionPaySchema, sectionForCertSource, certIncomePosts, certIncomeAmount, type CertQuery } from '@/server/dto/certs.dto';
import { deviceTypesService } from '@/server/services/deviceTypes.service';
import { productsService } from '@/server/services/products.service';
import { financeService } from '@/server/services/finance.service';
import { financeRepo } from '@/server/repositories/finance.repo';
import { sealMarker } from '@/server/dto/products.dto';
import { usersRepo } from '@/server/repositories/users.repo';
import { branchesRepo } from '@/server/repositories/branches.repo';
import { branchFinanceSection } from '@/server/lib/branchScope';
import { BRANCH_ROLE } from '@/server/dto/permissions.dto';
import { badRequest, notFound } from '@/server/lib/errors';

const m2 = (n: unknown) => (Math.round((Number(n) || 0) * 100) / 100).toFixed(2);

// slug филиала (astana|almaty) → branchId. Для просмотра Выездной филиала админом.
const BRANCH_SECTION_BY_SLUG: Record<string, string> = { astana: 'branch', almaty: 'branch_almaty' };
async function branchIdBySlug(slug?: string | null): Promise<string | null> {
  if (!slug) return null;
  const section = BRANCH_SECTION_BY_SLUG[slug];
  if (!section) return null;
  const all = await branchesRepo.listActive();
  return all.find((b: { id: string; name?: string | null; city?: string | null }) => branchFinanceSection(b) === section)?.id ?? null;
}

// Какое клеймо должно быть списано у ИТОГОВОГО состояния поверки (docType='cert').
// Считаем по isCertSettled, а не по isCertPaid: на бесплатной поверке клеймо
// расходуется физически так же, как на платной — нет только денег. Иначе остаток
// клейм на складе завышался бы на каждой бесплатной поверке.
function sealFor(cert: { docType?: string | null; sealType?: string | null; payStatus?: string | null }): 'СЛ' | 'ПЛ' | null {
  return isCertSettled(cert.payStatus) ? sealMarker(cert.docType, cert.sealType) : null;
}

// ── Доход прямого сертификата/извещения (смешанная оплата → приход на счета) ──
type CertRow = { id: string; source?: string | null; payStatus?: string | null; amount?: unknown; paidAmount?: unknown; commissionPaidAt?: unknown; docType?: string | null; serialNo?: string | null; checkDate?: unknown; client?: string | null; invoiceType?: string | null; orderId?: string | null; branchId?: string | null };

// Раздел финансов ДОХОДА серта — по ФИЛИАЛУ серта: Астана→'branch', Алматы→
// 'branch_almaty' (деньги филиала идут на его счёт, не в Тараз); без филиала/головной
// → по источнику (Выездная/САМИ/… → 'poverka'). Так финансы Тараза не включают деньги
// филиала — там только проделанная работа (серты).
async function certSection(cert: { source?: string | null; branchId?: string | null }): Promise<string> {
  if (cert.branchId) {
    const s = branchFinanceSection(await branchesRepo.get(cert.branchId));
    if (s) return s;   // 'branch' | 'branch_almaty' — филиал
  }
  return sectionForCertSource(cert.source);   // 'poverka' (или legacy 'branch' по источнику)
}
const srcLabel = (section: string) => (section === 'poverka' ? 'Поверка' : 'Филиал');

// Метка счёта в сертификате (invoiceType) → категория финсчёта.
const INVOICE_CATEGORY: Record<string, string> = { 'Каспи': 'kaspi', 'БЦК': 'bck', 'Наличка': 'nalichka' };
// Источники, где счёт дохода определяется полем invoiceType (колонка «СЧЁТ» управляет
// маршрутом дохода; смена счёта в списке переводит деньги). Пока только «Районы».
const INVOICE_ROUTED = new Set(['Районы']);
// Доход маршрутизируется полем invoiceType (колонка «СЧЁТ» = где реально деньги):
// «Районы» всегда; «Выездная БЕЗ заявки» — тоже (с заявкой доход идёт через payOrder).
function invoiceRouted(cert: { source?: string | null; orderId?: string | null }): boolean {
  return INVOICE_ROUTED.has(cert.source || '') || (cert.source === 'Выездная' && !cert.orderId);
}
type PayLine = { accountId: string; amount: number };

// Сторнируем действующий доход сертификата (обратной операцией, баланс к нулю).
async function reverseCertIncome(certId: string, actor: { id: string; name?: string } | null | undefined, tx: Executor) {
  const ops = (await financeRepo.findByCert(certId, tx)).filter(o => o.opType === 'Приход' && !o.reversedAt && !o.reverses);
  for (const o of ops) await financeService.reverseOperation(o.id, actor?.id ?? null, tx);
  return ops.length;
}

// Раскладка дохода: явные строки оплаты или (пусто) весь доход на счёт раздела.
// Цель = фактически внесённая сумма (полная цена или частичная — см. certIncomeAmount).
async function resolveCertAlloc(cert: CertRow, payments: PayLine[] | undefined, tx: Executor): Promise<PayLine[]> {
  const amount = certIncomeAmount(cert);
  const section = await certSection(cert);   // раздел дохода — по филиалу серта
  // Районы: доход ВСЕГДА на счёт из поля invoiceType (колонка «СЧЁТ» — единый источник),
  // независимо от переданных строк оплаты. Так показанный счёт = где реально деньги.
  if (invoiceRouted(cert)) {
    const cat = cert.invoiceType ? INVOICE_CATEGORY[cert.invoiceType] : null;
    const acc = (cat && await financeRepo.accountBySectionCategory(section, cat, tx)) || await financeRepo.defaultAccount(section, tx);
    if (!acc) throw badRequest('Нет счёта для дохода — заведите счёт в разделе (Финансы → Привязка счетов)');
    return [{ accountId: acc.id, amount }];
  }
  let alloc = (payments || []).map(p => ({ accountId: String(p.accountId), amount: Math.round((Number(p.amount) || 0) * 100) / 100 })).filter(p => p.accountId && p.amount > 0);
  if (!alloc.length) {
    const acc = await financeRepo.defaultAccount(section, tx);
    if (!acc) throw badRequest('Нет счёта для дохода — заведите счёт в разделе (Финансы → Привязка счетов)');
    alloc = [{ accountId: acc.id, amount }];
  }
  const sum = alloc.reduce((s, p) => s + p.amount, 0);
  if (Math.abs(sum - amount) > 0.01) throw badRequest(`Сумма оплат (${m2(sum)}) должна равняться внесённой сумме (${m2(amount)})`);
  return alloc;
}

// Идемпотентная сверка дохода: приводит доход сертификата к нужному состоянию
// (оплачено+не Выездная+цена>0 → приход по раскладке; иначе → сторно). Не трогает
// уже проведённый доход, если раскладка не изменилась (правка не-оплатных полей).
async function syncCertIncome(cert: CertRow, payments: PayLine[] | undefined, actor: { id: string; name?: string } | null | undefined, tx: Executor) {
  const existing = (await financeRepo.findByCert(cert.id, tx)).filter(o => o.opType === 'Приход' && !o.reversedAt && !o.reverses);
  if (!certIncomePosts(cert)) { if (existing.length) await reverseCertIncome(cert.id, actor, tx); return; }
  // Оплату не меняли (payments не переданы) и уже проведён доход на нужную сумму —
  // не трогаем (сохраняем разбивку по счетам, вкл. частичные/смешанные оплаты).
  const target = certIncomeAmount(cert);
  // Районы: счёт дохода зависит от invoiceType, поэтому НЕ применяем sum-based no-op —
  // даём дойти до сверки по счетам (ниже), чтобы смена счёта перепровела доход.
  if (!invoiceRouted(cert) && (!payments || !payments.length) && existing.length) {
    const have = Math.round(existing.reduce((s, o) => s + (Number(o.amount) || 0), 0) * 100) / 100;
    if (Math.abs(have - target) <= 0.01) return;
  }
  const alloc = await resolveCertAlloc(cert, payments, tx);
  const norm = (arr: PayLine[]) => arr.map(p => `${p.accountId}:${p.amount.toFixed(2)}`).sort().join('|');
  if (existing.length && norm(existing.map(o => ({ accountId: o.accountId as string, amount: Number(o.amount) }))) === norm(alloc)) return;
  if (existing.length) await reverseCertIncome(cert.id, actor, tx);
  const src = srcLabel(await certSection(cert));
  for (const p of alloc) {
    const acc = await financeRepo.findAccount(p.accountId, tx);
    if (!acc) throw badRequest('Счёт оплаты не найден');
    await financeService.createOperation(
      { opType: 'Приход', accountId: p.accountId, amount: m2(p.amount), name: `${cert.docType === 'izv' ? 'Извещение' : 'Сертификат'} ${cert.source || ''}${cert.serialNo ? ' №' + cert.serialNo : ''}`.slice(0, 200), source: src, certId: cert.id, accountName: acc.name },
      actor?.id ?? null, tx,
    );
  }
}

// Выездная: доход проведён на уровне ЗАЯВКИ (payOrder сумма цен позиций). Если
// сумму серта правят после оплаты, доход заявки надо скорректировать на дельту —
// иначе счёт филиала остаётся с прежней суммой (баг: правка 5000→4000 не уменьшала
// общий счёт). Сторнируем проведённый доход и перепроводим на новую сумму, сохраняя
// раскладку по счетам (для смешанной оплаты — пропорционально).
async function adjustOrderIncome(orderId: string, delta: number, actor: { id: string; name?: string } | null | undefined, tx: Executor) {
  const live = (await financeRepo.findByOrder(orderId, tx)).filter(o => o.opType === 'Приход' && !o.reversedAt && !o.reverses);
  if (!live.length) return;   // заявка ещё не оплачена — доход заводится только через payOrder
  const r2 = (n: number) => Math.round(n * 100) / 100;
  const posted = r2(live.reduce((s, o) => s + (Number(o.amount) || 0), 0));
  const target = r2(posted + delta);
  const name = (live[0].name as string) || 'Поверка (выездная)';
  const src = (live[0].source as string) || 'Поверка';
  const fracs = posted > 0
    ? live.map(o => ({ accountId: o.accountId as string, frac: (Number(o.amount) || 0) / posted }))
    : [{ accountId: live[0].accountId as string, frac: 1 }];
  for (const o of live) await financeService.reverseOperation(o.id, actor?.id ?? null, tx);
  if (target <= 0.01) return;   // всё обнулилось — остаётся только сторно
  let acc = 0;
  const alloc = fracs.map((f, i) => { const a = i === fracs.length - 1 ? r2(target - acc) : r2(target * f.frac); acc = r2(acc + a); return { accountId: f.accountId, amount: a }; });
  for (const p of alloc) {
    if (p.amount <= 0) continue;
    const account = await financeRepo.findAccount(p.accountId, tx);
    if (!account) continue;
    await financeService.createOperation(
      { opType: 'Приход', accountId: p.accountId, amount: m2(p.amount), name, source: src, orderId, accountName: account.name },
      actor?.id ?? null, tx,
    );
  }
}

export const certsService = {
  async list(q: CertQuery, viewer?: { id: string; role?: string | null } | null) {
    // Роль 'branch' видит только серты своего филиала (скоуп по branchId). Остальные
    // (admin/директор) — конкретный филиал по ?branch=astana|almaty (для кабинета филиала).
    const branchId = viewer?.role === BRANCH_ROLE
      ? await usersRepo.branchOf(viewer.id)
      : await branchIdBySlug(q.branch);
    // «Выездная» — единственный источник, общий с филиалами (Астана/Алматы). Без явного
    // выбора филиала он должен показывать ТОЛЬКО головной (Тараз) + серты без филиала,
    // чтобы серты филиала сюда не смешивались (у филиала своя страница ?branch=astana).
    // По заявке (orderId) и в корзине скоуп не навязываем.
    // branch=all — явный запрос «все филиалы» (напр. экран «База данных»): скоуп не навязываем.
    const headBranchId = (!branchId && q.branch !== 'all' && !q.orderId && q.source === 'Выездная')
      ? await branchesRepo.headId()
      : null;
    return certsRepo.list({
      source: q.source ?? null,
      archived: q.archived ?? false,
      type: q.orderId ? null : (q.type || 'cert'),   // по заявке — все её сертификаты, без фильтра по типу
      orderId: q.orderId ?? null,
      branchId,   // null у обычных ролей → без фильтра по филиалу (как было)
      headBranchId,   // скоуп головного для Выездной без выбранного филиала
      trash: q.trash ?? false,   // корзина
    });
  },

  // Текущий счёт оплаты сертификата. Для Выездной доход проведён на уровне
  // ЗАЯВКИ (orderId), для прямых — на уровне серта (certId). Возвращает счета,
  // на которых сейчас лежит приход, и сумму — для показа/смены в модалке.
  async payInfo(certId: string) {
    const cert = await certsRepo.findById(certId);
    if (!cert) throw notFound('Сертификат не найден');
    const ops = cert.orderId
      ? await financeRepo.findByOrder(cert.orderId)
      : await financeRepo.findByCert(certId);
    const live = ops.filter(o => o.opType === 'Приход' && !o.reversedAt && !o.reverses);
    const accounts = live.map(o => ({ accountId: o.accountId as string, accountName: (o.accountName as string) || null, amount: Number(o.amount) || 0 }));
    const total = accounts.reduce((s, a) => s + a.amount, 0);
    return { orderId: cert.orderId ?? null, byOrder: !!cert.orderId, accounts, total: m2(total) };
  },

  // Исправить оплату: сторнируем весь проведённый доход (по заявке или по серту)
  // и заводим один приход на новый счёт. По умолчанию — та же сумма; если передан
  // amount (мастер ошибся в сумме) — на новую сумму. Для Выездной это меняет
  // оплату ВСЕЙ заявки (все её позиции). Всё одной транзакцией.
  async changePayAccount(certId: string, input: unknown, actor?: { id: string; name?: string } | null) {
    const { accountId, amount } = z.object({
      accountId: z.string().uuid('Выберите счёт'),
      amount: z.coerce.number().positive('Сумма должна быть больше 0').optional(),
    }).parse(input);
    const cert = await certsRepo.findById(certId);
    if (!cert) throw notFound('Сертификат не найден');
    // Раздел считаем ДО транзакции (это чтение справочника филиалов).
    const wantSection = await certSection(cert);
    return db.transaction(async (tx) => {
      const ops = cert.orderId
        ? await financeRepo.findByOrder(cert.orderId, tx)
        : await financeRepo.findByCert(certId, tx);
      const live = ops.filter(o => o.opType === 'Приход' && !o.reversedAt && !o.reverses);
      if (!live.length) throw badRequest('Нет проведённого дохода — счёт менять нечего (проверьте, что оплата принята)');
      const total = live.reduce((s, o) => s + (Number(o.amount) || 0), 0);
      const acc = await financeRepo.findAccount(accountId, tx);
      if (!acc) throw badRequest('Счёт не найден');
      // Только счёт СВОЕГО раздела: иначе мастер филиала мог бы этой кнопкой
      // (или прямым запросом) увести доход филиала на счёт Тараза.
      if ((acc.section || 'other') !== wantSection) {
        throw badRequest(`Счёт «${acc.name}» не из раздела этой поверки (${srcLabel(wantSection)}) — выберите счёт своего раздела`);
      }
      // Новая сумма: если мастер её задал — на неё, иначе прежний итог.
      const newTotal = amount != null ? m2(amount) : m2(total);
      // «Ничего не меняется» только если и счёт тот же, и сумма не менялась.
      const sameAmount = amount == null || Math.abs(Number(amount) - total) < 0.01;
      const sameOnly = live.length === 1 && live[0].accountId === accountId && sameAmount;
      if (sameOnly) return { ok: true, unchanged: true, account: acc.name, total: m2(total) };
      const name = (live[0].name as string) || 'Поверка (выездная)';
      const src = (live[0].source as string) || 'Поверка';
      for (const o of live) await financeService.reverseOperation(o.id, actor?.id ?? null, tx);
      await financeService.createOperation(
        { opType: 'Приход', accountId, amount: m2(newTotal), name, source: src, accountName: acc.name,
          ...(cert.orderId ? { orderId: cert.orderId } : { certId }) },
        actor?.id ?? null, tx,
      );
      // доход переведён на один реальный счёт → это больше не зачёт: снимаем метку «Смешанная»
      if (!cert.orderId) await certsRepo.update(certId, { settledByOffset: false }, tx);
      return { ok: true, account: acc.name, total: newTotal };
    });
  },

  async create(input: unknown, actor?: { id: string; name?: string } | null) {
    const data = certUpsertSchema.parse(input);
    const { payments, ...certData } = data;
    const fields = cleanCertFields(certData);
    // fio/address — NOT NULL в БД без дефолта: гарантируем непустую строку (иначе 500).
    fields.fio ??= '';
    fields.address ??= '';
    // Автор сертификата — для аналитики по сотрудникам (раньше не сохранялся).
    if (actor?.id) fields.createdBy = actor.id;
    // Филиал сертификата — из филиала создателя (для скоупа кабинета филиала),
    // если явно не задан. У головного офиса → его филиал (Тараз).
    if (fields.branchId == null && actor?.id) fields.branchId = await usersRepo.branchOf(actor.id);
    // «Не годен» = ИЗВЕЩЕНИЕ. Если тип документа не задан явно (кабинет мастера его
    // не шлёт), непригодный счётчик автоматически уходит в Извещения, а не в
    // Сертификаты. Явный docType офиса (izv-вкладка) не трогаем.
    if (fields.result === 'Не годен' && fields.docType == null) fields.docType = 'izv';
    // ЗАПРЕТ ДУБЛЕЙ: только КЛЕЙМО уникально (физически одно). Заводской № НЕ
    // блокируем — счётчик может повториться (напр. повторная поверка); дубль зав.№
    // только подсвечивается в списке как предупреждение.
    const stampNo = String(fields.stampNo ?? '').trim();
    if (stampNo) {
      const d = await certsRepo.findByStamp(stampNo, null);
      if (d) throw badRequest(`Клеймо № ${stampNo} уже используется (${d.fio}, ${d.source}). Клеймо должно быть уникальным.`);
    }
    // Сертификат + списание клейма + доход (если «Оплачено», не Выездная) — одной
    // транзакцией. Всё считаем по сохранённой строке (итоговое состояние).
    const row = await db.transaction(async (tx) => {
      const created = await certsRepo.create(fields, tx);
      await productsService.syncCertSeal({ id: created.id, serialNo: created.serialNo }, sealFor(created), actor, tx);
      await syncCertIncome(created, payments, actor, tx);
      return created;
    });
    // Продвигаем порядковый счётчик клейма ЭТОГО МЕНЕДЖЕРА (у каждого свой): клеймо
    // числовое → следующий = +1. Другой менеджер этого не видит. Best-effort.
    const usedStamp = Number(String(row.stampNo ?? '').trim());
    if (Number.isFinite(usedStamp) && usedStamp > 0 && actor?.id) { try { await usersRepo.update(actor.id, { stampSeqNext: usedStamp + 1 }); } catch { /* noop */ } }
    // Самообучение справочника типов приборов (best-effort, не роняет сохранение).
    if (fields.meterType) await deviceTypesService.touch(fields.meterType);
    return row;
  },

  async update(id: string, input: unknown, actor?: { id: string; name?: string } | null) {
    if (!id) throw badRequest('id is required');
    const data = certUpdateSchema.parse(input);
    const { payments, ...certData } = data;
    const fields = cleanCertFields(certData);
    // нельзя занулять NOT NULL поля — если пришёл null, пишем ''
    if ('fio' in fields && fields.fio == null) fields.fio = '';
    if ('address' in fields && fields.address == null) fields.address = '';
    // «Не годен» = ИЗВЕЩЕНИЕ (как в create). Если правят результат на «Не годен» и
    // тип документа не задан явно (кабинет мастера), переводим позицию в Извещения.
    if (fields.result === 'Не годен' && !('docType' in fields)) fields.docType = 'izv';
    // Текущее состояние серта ДО правки — нужно для проверки дубля клейма и для
    // корректировки дохода заявки при изменении цены Выездной.
    const before = await certsRepo.findById(id);
    // ЗАПРЕТ ДУБЛЕЙ только по КЛЕЙМУ (при реальной смене значения). Заводской № НЕ
    // блокируем — счётчик может повториться; дубль зав.№ лишь подсвечивается.
    if ('stampNo' in fields) {
      const v = String(fields.stampNo ?? '').trim();
      if (v && v !== String(before?.stampNo ?? '').trim()) {
        const d = await certsRepo.findByStamp(v, id);
        if (d) throw badRequest(`Клеймо № ${v} уже используется (${d.fio}, ${d.source}). Клеймо должно быть уникальным.`);
      }
    }
    // Правка + пересверка клейма и дохода (статус оплаты/цена/раскладка могли
    // измениться) — одной транзакцией. Оплатили → приход/клеймо; откатили → сторно.
    const row = await db.transaction(async (tx) => {
      const updated = await certsRepo.update(id, fields, tx);
      if (!updated) return null;
      await productsService.syncCertSeal({ id: updated.id, serialNo: updated.serialNo }, sealFor(updated), actor, tx);
      await syncCertIncome(updated, payments, actor, tx);
      // Выездная с заявкой: доход на уровне заявки. Если изменили цену серта —
      // скорректировать доход заявки на дельту (иначе общий счёт не уменьшится).
      if (before && updated.source === 'Выездная' && updated.orderId && 'amount' in fields) {
        const delta = (Math.round((Number(updated.amount) || 0) * 100) - Math.round((Number(before.amount) || 0) * 100)) / 100;
        if (Math.abs(delta) > 0.01) await adjustOrderIncome(updated.orderId, delta, actor, tx);
      }
      return updated;
    });
    if (!row) throw notFound('Certificate not found');
    if ('meterType' in fields && fields.meterType) await deviceTypesService.touch(fields.meterType);
    return row;
  },

  // Удаление = В КОРЗИНУ (мягкое): сторнируем доход (баланс к нулю) + возвращаем клейма
  // на склад + ставим deleted_at (строка остаётся). Ссылки на серт не рвём (для
  // восстановления). Из корзины можно вернуть (restore) или стереть насовсем (purge).
  async remove(id: string, actor?: { id: string; name?: string } | null) {
    if (!id) throw badRequest('id is required');
    await db.transaction(async (tx) => {
      await reverseCertIncome(id, actor, tx);
      await productsService.releaseCertConsumables(id, tx);
      await certsRepo.softDelete(id, tx);
    });
    return { ok: true };
  },

  // Восстановление из корзины: снимаем deleted_at + пересобираем клеймо и доход
  // (если серт «Оплачено»/«Есть остаток» — доход проведётся заново).
  async restore(id: string, actor?: { id: string; name?: string } | null) {
    if (!id) throw badRequest('id is required');
    const row = await db.transaction(async (tx) => {
      const r = await certsRepo.restore(id, tx);
      if (!r) return null;
      await productsService.syncCertSeal({ id: r.id, serialNo: r.serialNo }, sealFor(r), actor, tx);
      await syncCertIncome(r as CertRow, undefined, actor, tx);
      return r;
    });
    if (!row) throw notFound('Сертификат не найден в корзине');
    return { ok: true };
  },

  // Окончательное удаление из корзины (с концами): снимаем cert_id с финопер (FK) +
  // возвращаем остаточные клейма + жёсткий DELETE. Доход уже сторнирован при удалении.
  async purge(id: string) {
    if (!id) throw badRequest('id is required');
    await db.transaction(async (tx) => {
      await financeRepo.detachCert(id, tx);
      await productsService.releaseCertConsumables(id, tx);
      await certsRepo.remove(id, tx);
    });
    return { ok: true };
  },

  // Приём оплаты заявки (выездной мастер): смешанная оплата → приход на счета
  // раздела «Поверка», сертификаты заявки → «Оплачено» + списание клейма. Всё
  // одной транзакцией. Итог = сумма цен позиций; оплаты должны его покрыть.
  async payOrder(orderId: string, input: unknown, actor?: { id: string; name?: string } | null) {
    if (!orderId) throw badRequest('orderId is required');
    const { payments, force } = poverkaPaymentSchema.parse(input);
    const certs = await certsRepo.list({ orderId, archived: false });
    if (!certs.length) throw badRequest('В заявке нет позиций для оплаты');
    // Защита от двойной оплаты по ФАКТУ дохода, а не по статусу позиций: если по
    // заявке уже есть живой приход (не сторнированный), повторный приём задвоил бы
    // доход — возможна переплата. Статус «Оплачено» дырявый (добавленная после
    // оплаты позиция его сбрасывает). Без force — стоп; фронт показывает модалку выбора.
    if (!force) {
      const live = (await financeRepo.findByOrder(orderId)).filter(o => o.opType === 'Приход' && !o.reversedAt && !o.reverses);
      const already = live.reduce((s, o) => s + (Number(o.amount) || 0), 0);
      if (already > 0.01) throw badRequest(`Заявка уже оплачена (${m2(already)}). Повторный приём задвоит доход — подтвердите «Провести платёж».`);
    }
    const total = certs.reduce((s, c) => s + Number(c.amount || 0), 0);
    if (total <= 0) throw badRequest('У позиций не указана цена — заполните «Цена» в позициях');
    const paid = payments.reduce((s, p) => s + Number(p.amount || 0), 0);
    if (Math.abs(paid - total) > 0.01) throw badRequest(`Сумма оплат (${m2(paid)}) должна равняться итогу (${m2(total)})`);

    // Раздел/метка дохода — по ФИЛИАЛУ заявки (позиции одного филиала): Астана → «Филиал»
    // на её счёт; головной → «Поверка». Деньги филиала не попадают в финансы Тараза.
    const section = await certSection(certs[0] as CertRow);
    const src = srcLabel(section);
    const opName = src === 'Поверка' ? 'Поверка (выездная)' : 'Выездная (филиал)';
    return db.transaction(async (tx) => {
      for (const p of payments) {
        const acc = await financeRepo.findAccount(p.accountId, tx);
        if (!acc) throw badRequest('Счёт оплаты не найден');
        await financeService.createOperation(
          { opType: 'Приход', accountId: p.accountId, amount: m2(p.amount), name: opName, source: src, orderId, accountName: acc.name },
          actor?.id ?? null, tx,
        );
      }
      // Все позиции заявки → «Оплачено» (+ списание клейма по каждой).
      for (const c of certs) {
        const upd = await certsRepo.update(c.id, { payStatus: 'Оплачено' }, tx);
        await productsService.syncCertSeal({ id: upd.id, serialNo: upd.serialNo }, sealFor(upd), actor, tx);
      }
      return { ok: true, total: m2(total), count: certs.length };
    });
  },

  // Оплата по клиенту (Блок 1, не Выездная): все ожидающие сертификаты клиента
  // → «Оплачено» по цене за штуку; доход проводится ПО-СЕРТИФИКАТНО (правильно
  // линкуется/сторнируется), смешанная раскладка «жадно» распределяется по
  // сертификатам. Плюс опциональная выплата комиссии клиенту (Расход). Всё —
  // одной транзакцией.
  async payByClient(input: unknown, actor?: { id: string; name?: string } | null) {
    const { source, docType, client, pricePerCert, count: wantCount, dateFrom, dateTo, payments, settleCommission } = payByClientSchema.parse(input);
    if (source === 'Выездная') throw badRequest('Для Выездной оплата идёт через заявку мастера, не здесь');
    const round2 = (n: unknown) => Math.round((Number(n) || 0) * 100) / 100;
    const price = round2(pricePerCert);
    if (price <= 0) throw badRequest('Укажите цену за сертификат');

    const rows = await certsRepo.list({ source, archived: false, type: docType || 'cert' });
    const isoDate = (d: unknown) => (d ? String(d).slice(0, 10) : '');
    const awaiting = rows.filter(c => {
      if ((c.client || '') !== client || isCertSettled(c.payStatus)) return false;
      const d = isoDate(c.checkDate);
      if (dateFrom && d < dateFrom) return false;   // диапазон дат поверки
      if (dateTo && d > dateTo) return false;
      return true;
    })
      // Оплачиваем ПО ДАТЕ ПОВЕРКИ (старые первыми, FIFO) — как на экране (по возр.),
      // чтобы серты задним числом (ранние даты) закрывались первыми, а не оставались.
      .sort((a, b) => (isoDate(a.checkDate) || '9999-99-99').localeCompare(isoDate(b.checkDate) || '9999-99-99'));
    if (!awaiting.length) throw badRequest('Нет сертификатов в ожидании за выбранный период');
    // Оплачиваем указанное число (первые N ожидающих) или все, если не задано.
    const count = wantCount ? Math.min(wantCount, awaiting.length) : awaiting.length;
    const targets = awaiting.slice(0, count);
    // «Долг» каждого сертификата: свежий (В ожидании) — по введённой цене; уже
    // частично оплаченный («Есть остаток») — по своему остатку (amount − paidAmount).
    const dueOf = (c: CertRow) => {
      const amt = round2(c.amount); const paidC = round2(c.paidAmount);
      return amt > 0 ? round2(amt - paidC) : price;   // amt=0 → свежий, берём цену
    };
    const priceOf = (c: CertRow) => (round2(c.amount) > 0 ? round2(c.amount) : price);

    const incomeTotal = round2(targets.reduce((s, c) => s + dueOf(c), 0));   // итог к оплате (остаток по выбранным)
    const paid = round2(payments.reduce((s, p) => s + round2(p.amount), 0)); // сколько реально приняли
    if (paid <= 0) throw badRequest('Укажите принятую сумму');
    if (paid - incomeTotal > 0.01) throw badRequest(`Принято (${m2(paid)}) больше итога (${m2(incomeTotal)})`);

    return db.transaction(async (tx) => {
      // Пул принятых денег: закрываем сертификаты ПО ПОРЯДКУ. Полностью закрытый →
      // «Оплачено»; один недокрытый → «Есть остаток» (доход = внесённая часть);
      // остальные не трогаем (остаются «В ожидании»).
      const pool = payments.map(p => ({ accountId: String(p.accountId), left: round2(p.amount), offset: !!p.offset }));
      let pi = 0; let closed = 0; let partialId: string | null = null;
      for (const c of targets) {
        const due = dueOf(c);
        if (due <= 0.005) continue;
        // сколько можем внести в этот серт из пула
        let take = 0; const alloc: PayLine[] = [];
        let need = due;
        while (need > 0.001 && pi < pool.length) {
          const t = round2(Math.min(need, pool[pi].left));
          if (t > 0) { alloc.push({ accountId: pool[pi].accountId, amount: t }); pool[pi].left = round2(pool[pi].left - t); need = round2(need - t); take = round2(take + t); }
          if (pool[pi].left <= 0.001) pi++;
        }
        if (take <= 0.005) break;   // деньги кончились — остальные оставляем «В ожидании»
        const full = take + 0.005 >= due;
        const newPaid = round2(priceOf(c) === due ? take : round2(round2(c.paidAmount) + take)); // накопительно для «Есть остаток»
        // «Смешанная» НЕ помечаем флагом: она вычисляется из числа счетов дохода
        // серта (2+ счёта = доли = «Смешанная»). Доход разносится по alloc ниже —
        // если серт закрыт кэшем + зачётом или двумя счетами, у него будет 2+ счёта.
        const upd = await certsRepo.update(c.id, {
          amount: String(priceOf(c)),
          paidAmount: String(full ? priceOf(c) : newPaid),
          payStatus: full ? 'Оплачено' : 'Есть остаток',
        }, tx);
        await productsService.syncCertSeal({ id: upd.id, serialNo: upd.serialNo }, sealFor(upd), actor, tx);
        // Доход этого сертификата за эту оплату = внесённая часть (alloc), привязан к certId.
        const src = srcLabel(await certSection(upd));
        for (const p of alloc) {
          const acc = await financeRepo.findAccount(p.accountId, tx);
          if (!acc) throw badRequest('Счёт оплаты не найден');
          await financeService.createOperation(
            { opType: 'Приход', accountId: p.accountId, amount: m2(p.amount), name: `${upd.docType === 'izv' ? 'Извещение' : 'Сертификат'} ${upd.source || ''}${upd.serialNo ? ' №' + upd.serialNo : ''}`.slice(0, 200), source: src, certId: upd.id, accountName: acc.name },
            actor?.id ?? null, tx,
          );
        }
        if (full) closed++; else { partialId = upd.id; break; }
      }
      // ── ВЗАИМОРАСЧЁТ: гасим наш долг по комиссии ТЭЦ зачётом ──
      // Расход комиссии проводится на ТОТ ЖЕ счёт, что и приход (итог на счёте = приход
      // − комиссия). Отдельно наличку не трогаем. Комиссия — по сертификатам ТЭЦ.
      let settledComm = 0; let settledSum = 0;
      if (settleCommission) {
        const per = round2(settleCommission.perCert);
        const commRows = await certsRepo.list({ source: 'ТЭЦ', archived: false, type: 'cert' });
        const pendingComm = commRows.filter(c => {
          if (c.commissionPaidAt) return false;
          const d = isoDate(c.checkDate);
          if (settleCommission.dateFrom && d < settleCommission.dateFrom) return false;
          if (settleCommission.dateTo && d > settleCommission.dateTo) return false;
          return true;
        });
        const cCount = settleCommission.count ? Math.min(settleCommission.count, pendingComm.length) : pendingComm.length;
        const cTargets = pendingComm.slice(0, cCount);
        if (cTargets.length && per > 0) {
          const cTotal = round2(per * cTargets.length);
          const acc = await financeRepo.findAccount(settleCommission.accountId, tx);
          if (!acc) throw badRequest('Счёт взаиморасчёта не найден');
          const op = await financeService.createOperation(
            { opType: 'Расход', accountId: settleCommission.accountId, amount: m2(cTotal), name: `Взаиморасчёт: комиссия (ТЭЦ) — ${cTargets.length} серт.`.slice(0, 200), source: 'Расходы', expenseCat: 'Комиссия клиенту', accountName: acc.name },
            actor?.id ?? null, tx,
          );
          const when = op?.opDate ? new Date(op.opDate as unknown as string) : new Date();
          for (const c of cTargets) await certsRepo.update(c.id, { commissionPaidAt: when }, tx);
          settledComm = cTargets.length; settledSum = cTotal;
        }
      }
      return { ok: true, closed, partial: !!partialId, paid: m2(paid), settledComm, settledSum: m2(settledSum) };
    });
  },

  // Выплата комиссии клиенту за сертификаты ТЭЦ (наш долг перед клиентом).
  // Кнопка/блок живёт на экране ВДК, но комиссия считается по ТЭЦ-сертам.
  // Отмечает выбранные сертификаты commission_paid_at + один Расход на сумму.
  async payCommission(input: unknown, actor?: { id: string; name?: string } | null) {
    const { dateFrom, dateTo, perCert, accountId, count: wantCount } = commissionPaySchema.parse(input);
    const round2 = (n: unknown) => Math.round((Number(n) || 0) * 100) / 100;
    const per = round2(perCert);
    if (per <= 0) throw badRequest('Укажите комиссию за сертификат');
    if (!accountId) throw badRequest('Выберите счёт для выплаты комиссии');
    const isoDate = (d: unknown) => (d ? String(d).slice(0, 10) : '');
    // Комиссия — только ТЭЦ; берём сертификаты без отметки о выплате в периоде.
    const rows = await certsRepo.list({ source: 'ТЭЦ', archived: false, type: 'cert' });
    const pending = rows.filter(c => {
      if (c.commissionPaidAt) return false;
      const d = isoDate(c.checkDate);
      if (dateFrom && d < dateFrom) return false;
      if (dateTo && d > dateTo) return false;
      return true;
    });
    if (!pending.length) throw badRequest('Нет сертификатов ТЭЦ без выплаченной комиссии за период');
    const count = wantCount ? Math.min(wantCount, pending.length) : pending.length;
    const targets = pending.slice(0, count);
    const total = round2(per * count);
    return db.transaction(async (tx) => {
      const acc = await financeRepo.findAccount(accountId, tx);
      if (!acc) throw badRequest('Счёт для выплаты комиссии не найден');
      const op = await financeService.createOperation(
        { opType: 'Расход', accountId, amount: m2(total), name: `Комиссия клиенту (ТЭЦ) — ${count} серт.`.slice(0, 200), source: 'Расходы', expenseCat: 'Комиссия клиенту', accountName: acc.name },
        actor?.id ?? null, tx,
      );
      const when = op?.opDate ? new Date(op.opDate as unknown as string) : new Date();
      for (const c of targets) await certsRepo.update(c.id, { commissionPaidAt: when }, tx);
      return { ok: true, count, total: m2(total) };
    });
  },

  // Отметить комиссию выплаченной задним числом (без денег) — напр. прошлый месяц.
  async markCommissionPaid(input: unknown) {
    const { dateFrom, dateTo } = commissionPaySchema.pick({ dateFrom: true, dateTo: true }).parse(input);
    const isoDate = (d: unknown) => (d ? String(d).slice(0, 10) : '');
    const rows = await certsRepo.list({ source: 'ТЭЦ', archived: false, type: 'cert' });
    const targets = rows.filter(c => {
      if (c.commissionPaidAt) return false;
      const d = isoDate(c.checkDate);
      if (dateFrom && d < dateFrom) return false;
      if (dateTo && d > dateTo) return false;
      return true;
    });
    return db.transaction(async (tx) => {
      const when = new Date();
      for (const c of targets) await certsRepo.update(c.id, { commissionPaidAt: when }, tx);
      return { ok: true, count: targets.length };
    });
  },
};
