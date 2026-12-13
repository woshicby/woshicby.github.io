/**
 * 影院座位页（卡片版）
 * - 卡片瀑布流（MasonryLayout，340/30）：影厅名+影院名+迷你座位图+底部统计
 * - 排序：最近观影日 新→老，同日按观影次数、影厅名
 * - 懒加载：首批 15 张，滚动到底部哨兵每批 +15
 * - 高级筛选（与票据收藏同款）：搜索 + 影院/影厅级联 + 厅特色(有评价/W+厅/到访≥2次) + 筛选标签行
 * - 点卡片 → 弹窗完整座位图（保留悬停评价/分区图例/中线）
 * - 深链：?hall=影院|影厅(编码) 直达弹窗；?cinema=&screen=&feat=&q= 恢复筛选
 * - 座位到访：从 JSON/tickets.json 电影票自动解析（N排N座 / N排N号 / 字母排X排N座），与票据收藏天然同步
 * - 影厅布局与座位评价：JSON/cinema-seats.json
 *   halls 配置两种形式：
 *     简式（规整厅）: { label?, rows: 10, seats: [左→右座位号序列, 0=无座], vAisles?, hAisles?, special?, center? }
 *     全式（不规则厅）: { label?, rows: [{ name: 排标签(数字/字母), seats: [左→右座位号] }, ...], 其余同简式 }
 *   座位号按物理左→右书写，从右往左编号的厅倒序写；缺座填 0；每排可不等长。
 *   vAisles = 竖过道所在列位置（1 基，"第 N 个位置之后"）；hAisles = 横过道（第 N 排之后）；
 *   hLines = 横向参考线（第 N 排之后，虚线非过道）；
 *   special = { "排标签-座号": 标记 }；disabled = { 排标签: [位置...] }（无障碍座等，0 号位+♿）；
 *   center = 银幕中线位置坐标（N.5 = 位置 N 与 N+1 之间，按最宽排计），缺省不画。
 *   zones.rules 支持位置型规则: ends = 排头/排尾；edge = N 头尾各前 N 位置；seats = 座号列表；无限制 = 整排。
 *   每排可不等长（梯形厅），渲染时短排两侧补隐形占位列自动居中，中线按最宽排对齐。
 *   notes = [{ date, title, note }]，按 date+title 精确匹配 tickets 条目。
 * - 每个影厅一张座位图：坐过的座位直接写观影次数数字、有评价的紫底，悬停/点按显示评价与观影列表
 *   观影列表条目带 subjectId 时可点击跳影评页（reviews.html?open=豆瓣ID）
 */
class SeatsManager {
    constructor() {
        this.cfg = { halls: {}, notes: [] };
        // key(影院|影厅) -> { key, cinema, hall, seats: Map(row_seat -> { row, seat, visits: [{date,title,subjectId}], note }) }
        this.halls = new Map();
        this.hallList = [];
        this.unparsed = [];
        this.tooltip = null;
        this.tooltipFor = null;
        this.currentKey = null;
        // 卡片层
        this.hallData = [];   // 每厅预计算: {key,cinema,hall,label,hallObj,norm,visitCount,ratedCount,lastDate,hasWPlus,seatCount,inferred}
        this.filtered = [];
        this.filters = { cinema: null, hall: null, feature: null, search: '' };
        this.pendingHall = null;
        this.renderedCount = 0;
        this.cardEls = [];
        this.masonryDestroy = null;
        this.sentinelObserver = null;
        this.BATCH = 15;
    }

    async init() {
        this.readUrlParams();
        const [tickets, cfg] = await Promise.all([
            fetchJSON('JSON/tickets.json', null),
            fetchJSON('JSON/cinema-seats.json', null)
        ]);
        if (!Array.isArray(tickets)) {
            document.getElementById('seats-masonry').innerHTML =
                '<p class="seats-empty">票据数据加载失败，请刷新重试</p>';
            return;
        }
        // 挂票根照片：与影评页同一套 日期_标题 索引（发布版 + 本地覆盖），两页显示一致
        try {
            const imageMap = await fetchJSONWithLocalOverlay('JSON/ticket-images.json', 'JSON/ticket-images.local.json', {});
            tickets.forEach(t => {
                const date8 = (t.date || '').substring(0, 10).replace(/-/g, '');
                t.images = imageMap[date8 + '_' + (t.title || '')] || [];
            });
        } catch (e) { /* 图片索引缺失不阻塞页面 */ }
        if (cfg && typeof cfg === 'object') {
            this.cfg = { halls: cfg.halls || {} };
        }
        // 建立厅名别名映射: cinema|别名 → cinema|规范key（同一物理厅的不同叫法归一）
        this.hallAliasMap = new Map();
        if (this.cfg && this.cfg.halls) {
            for (const key of Object.keys(this.cfg.halls)) {
                this.hallAliasMap.set(key, key);  // 规范 key 自身
                const sep = key.lastIndexOf('|');
                if (sep <= 0) continue;
                const cinema = key.slice(0, sep);
                for (const a of (this.cfg.halls[key].aliases || [])) {
                    this.hallAliasMap.set(cinema + '|' + a, key);
                }
            }
        }
        this.buildVisits(tickets);
        this.prepareHallData();
        this.renderStats();
        this.buildFilterGroups();
        this.bindToolbar();
        this.applyFilters();
        this.createTooltip();

        // 深链 ?hall= 直达弹窗
        if (this.pendingHall && this.halls.has(this.pendingHall)) {
            this.openHallModal(this.pendingHall);
            this.pendingHall = null;
            this.updateUrlParams();
        }
    }

    /** 解析座位号：N排N座/N排N号 → 数字排；X排N座/X排N号 → 字母排。其余返回 null */
    parseSeat(s) {
        const t = String(s).trim();
        let m = /^(\d+)排(\d+)[座号]$/.exec(t);
        if (m) return { row: parseInt(m[1], 10), seat: parseInt(m[2], 10) };
        m = /^([A-Za-z])排(\d+)[座号]$/.exec(t);
        if (m) return { row: m[1].toUpperCase(), seat: parseInt(m[2], 10) };
        return null;
    }

    buildVisits(tickets) {
        for (const t of tickets) {
            if (t.type !== 'movie' || !Array.isArray(t.seat) || !t.seat.length) continue;
            const cinema = t.location || '未知影院';
            const hall = t.hall || '未知影厅';
            const rawKey = cinema + '|' + hall;
            const key = this.hallAliasMap.get(rawKey) || rawKey;
            let h = this.halls.get(key);
            if (!h) {
                const sep = key.lastIndexOf('|');
                const nHall = sep > 0 ? key.slice(sep + 1) : hall;
                h = { key, cinema, hall: nHall, seats: new Map() };
                this.halls.set(key, h);
            }
            // 整条票据挂到厅上，供弹窗内"观影记录"列表使用（一张票只挂一次，不论几个座）
            if (!h.tickets) h.tickets = [];
            h.tickets.push(t);
            for (const s of t.seat) {
                const p = this.parseSeat(s);
                if (!p) { this.unparsed.push((t.title || '') + '(' + s + ')'); continue; }
                const sk = p.row + '_' + p.seat;
                let seat = h.seats.get(sk);
                if (!seat) {
                    seat = { row: p.row, seat: p.seat, visits: [] };
                    h.seats.set(sk, seat);
                }
                seat.visits.push({ date: t.date || '', title: t.title || '', subjectId: t.subjectId || '' });
            }
        }
        for (const h of this.halls.values()) {
            for (const seat of h.seats.values()) {
                seat.visits.sort((a, b) => (b.date || '').localeCompare(a.date || ''));
            }
        }
        // 补全无观影记录的纯配置厅: cfg.halls 里有 key 但 tickets 没记录的, 也生成空 hall
        if (this.cfg && this.cfg.halls) {
            for (const key of Object.keys(this.cfg.halls)) {
                if (!this.halls.has(key)) {
                    const sep = key.lastIndexOf('|');
                    if (sep > 0) {
                        const h = { key, cinema: key.slice(0, sep), hall: key.slice(sep + 1), seats: new Map() };
                        this.halls.set(key, h);
                    }
                }
            }
        }
        this.hallList = Array.from(this.halls.values()).sort((a, b) =>
            a.cinema.localeCompare(b.cinema, 'zh') || a.hall.localeCompare(b.hall, 'zh'));
    }

    /**
     * 归一化布局 → { rows: [{name, seats}], vAisles, hAisles, special, center, label, inferred }
     * 无配置的影厅：按见过的最大数字排/座号推断矩形（字母排不计入推断网格）。
     */
    normalizeLayout(h, layout) {
        const vAisles = layout.vAisles || [];
        const hAisles = layout.hAisles || [];
        const special = layout.special || {};
        const center = typeof layout.center === 'number' ? layout.center : null;
        let rows;
        if (Array.isArray(layout.rows) && layout.rows.length) {
            rows = layout.rows.map(r => ({
                name: String(r.name),
                seats: Array.isArray(r.seats) ? r.seats : []
            }));
        } else if (typeof layout.rows === 'number' && Array.isArray(layout.seats)) {
            rows = [];
            for (let i = 1; i <= layout.rows; i++) {
                rows.push({ name: String(i), seats: layout.seats.slice() });
            }
        } else {
            let maxRow = 0, maxCol = 0;
            for (const s of h.seats.values()) {
                if (typeof s.row === 'number') maxRow = Math.max(maxRow, s.row);
                maxCol = Math.max(maxCol, s.seat);
            }
            rows = [];
            for (let i = 1; i <= maxRow; i++) {
                rows.push({ name: String(i), seats: Array.from({ length: maxCol }, (_, j) => j + 1) });
            }
            return { rows, vAisles: [], hAisles: [], special: {}, center: null, label: layout.label || null, inferred: true };
        }
        return { rows, vAisles, hAisles, special, center, label: layout.label || null, inferred: false };
    }

    /**
     * 分区判定：rules 按顺序首个命中生效，default 兜底。
     * 位置型规则按物理位置匹配，支持不等长排（梯形厅）：
     *   ends = 匹配排头/排尾；edge = N 匹配头尾各前 N 个位置；seats = 座号列表；无限制 = 整排
     */
    zoneNameOf(zones, row, seat, pos) {
        if (!zones) return null;
        for (const r of (zones.rules || [])) {
            if (!r.rows.some(rv => String(rv) === String(row.name))) continue;
            if (r.ends) {
                if (pos === 1 || pos === row.seats.length) return r.name;
            } else if (r.edge) {
                const n = r.edge, len = row.seats.length;
                if (pos <= n || pos > len - n) return r.name;
            } else if (r.posRange) {
                const a = r.posRange[0], b = r.posRange[1];
                if (pos >= a && pos <= b) return r.name;
            } else if (r.seats) {
                if (r.seats.includes(seat)) return r.name;
            } else {
                return r.name;
            }
        }
        return zones.default || null;
    }

    /** 特殊座类别（零重力/躺椅等非分区座型）→ 紫色填充样式类。W+ 已升级为「W+专享区」分区（橙边框），不再走特殊座 */
    specialClsOf(label) {
        return 'special special-alt';
    }

    /* ================= 数据准备 / 统计 ================= */

    prepareHallData() {
        for (const h of this.hallList) {
            const layout = this.cfg.halls[h.key] || {};
            const norm = this.normalizeLayout(h, layout);
            let lastDate = '', visits = 0, rated = 0;
            const seatNotes = layout.seatNotes || {};
            for (const seat of h.seats.values()) {
                visits += seat.visits.length;
                // 有评价 = 针对座位本身的评价(seatNotes)
                if (seatNotes[seat.row + '-' + seat.seat]) rated++;
                const d = (seat.visits[0] && seat.visits[0].date) || '';
                if (d > lastDate) lastDate = d;
            }
            this.hallData.push({
                key: h.key, cinema: h.cinema, hall: h.hall,
                label: layout.label || h.hall, hallObj: h, norm,
                visitCount: visits, ratedCount: rated, lastDate,
                hasWPlus: ((layout.zones && layout.zones.rules) || []).some(r => r.name === 'W+专享区') || Object.values(norm.special || {}).some(v => v === 'W+'),
                seatCount: h.seats.size, inferred: norm.inferred
            });
        }
    }

    renderStats() {
        const cinemas = new Set();
        let visits = 0, rated = 0;
        for (const h of this.halls.values()) {
            cinemas.add(h.cinema);
            const seatNotes = (this.cfg.halls[h.key] || {}).seatNotes || {};
            for (const seat of h.seats.values()) {
                visits += seat.visits.length;
                if (seatNotes[seat.row + '-' + seat.seat]) rated++;
            }
        }
        document.getElementById('stat-cinemas').textContent = cinemas.size;
        document.getElementById('stat-total').textContent = this.halls.size;
        document.getElementById('stat-visits').textContent = visits;
        document.getElementById('stat-rated').textContent = rated;
        const fn = document.getElementById('seats-footnote');
        if (this.unparsed.length) {
            fn.textContent = this.unparsed.length + ' 条座位记录（格式无法解析）暂不上图';
        }
    }

    /* ================= 筛选 ================= */

    readUrlParams() {
        const p = new URLSearchParams(location.search);
        this.pendingHall = p.get('hall');
        this.filters.cinema = p.get('cinema');
        this.filters.hall = p.get('screen');
        this.filters.feature = p.get('feat');
        this.filters.search = p.get('q') || '';
        if (this.filters.search) document.getElementById('seats-search-input').value = this.filters.search;
    }

    updateUrlParams() {
        const p = new URLSearchParams();
        if (this.filters.cinema) p.set('cinema', this.filters.cinema);
        if (this.filters.hall) p.set('screen', this.filters.hall);
        if (this.filters.feature) p.set('feat', this.filters.feature);
        if (this.filters.search.trim()) p.set('q', this.filters.search.trim());
        const qs = p.toString();
        history.replaceState(null, '', qs ? '?' + qs : location.pathname);
    }

    buildFilterGroups() {
        // 影院组
        const cinemas = [...new Set(this.hallData.map(d => d.cinema))].sort((a, b) => a.localeCompare(b, 'zh'));
        this.renderFilterGroup('seats-cinema-filter', 'cinema', cinemas);
        // 影厅组（随影院级联）
        const halls = [...new Set(this.hallData
            .filter(d => !this.filters.cinema || d.cinema === this.filters.cinema)
            .map(d => d.hall))].sort((a, b) => a.localeCompare(b, 'zh'));
        this.renderFilterGroup('seats-hall-filter', 'hall', halls);
        // 厅特色组（计数按当前 影院+影厅 范围）
        const base = this.hallData.filter(d =>
            (!this.filters.cinema || d.cinema === this.filters.cinema) &&
            (!this.filters.hall || d.hall === this.filters.hall));
        const feats = [
            ['rated', '有评价', base.filter(d => d.ratedCount > 0).length],
            ['wplus', 'W+ 厅', base.filter(d => d.hasWPlus).length],
            ['multi', '到访≥2次', base.filter(d => d.visitCount >= 2).length]
        ];
        const el = document.getElementById('seats-feature-filter');
        el.innerHTML = '';
        for (const [val, name, count] of feats) {
            const b = document.createElement('button');
            b.className = 'filter-btn' + (this.filters.feature === val ? ' active' : '');
            b.textContent = name + ' ' + count;
            b.addEventListener('click', () => {
                this.filters.feature = this.filters.feature === val ? null : val;
                this.onFilterChange();
            });
            el.appendChild(b);
        }
    }

    renderFilterGroup(elId, field, values) {
        const el = document.getElementById(elId);
        el.innerHTML = '';
        const all = document.createElement('button');
        all.className = 'filter-btn' + (this.filters[field] == null ? ' active' : '');
        all.textContent = '全部';
        all.addEventListener('click', () => {
            this.filters[field] = null;
            this.onFilterChange();
        });
        el.appendChild(all);
        for (const v of values) {
            const b = document.createElement('button');
            b.className = 'filter-btn' + (this.filters[field] === v ? ' active' : '');
            b.textContent = v;
            b.addEventListener('click', () => {
                this.filters[field] = this.filters[field] === v ? null : v;
                this.onFilterChange();
            });
            el.appendChild(b);
        }
    }

    onFilterChange() {
        // 影院变了：若已选影厅不在新范围内则清掉
        if (this.filters.hall && !this.hallData.some(d =>
            d.cinema === this.filters.cinema && d.hall === this.filters.hall)) {
            this.filters.hall = null;
        }
        this.buildFilterGroups();
        this.applyFilters();
    }

    applyFilters() {
        const { cinema, hall, feature, search } = this.filters;
        const q = search.trim().toLowerCase();
        let list = this.hallData;
        if (cinema) list = list.filter(d => d.cinema === cinema);
        if (hall) list = list.filter(d => d.hall === hall);
        if (feature === 'rated') list = list.filter(d => d.ratedCount > 0);
        else if (feature === 'wplus') list = list.filter(d => d.hasWPlus);
        else if (feature === 'multi') list = list.filter(d => d.visitCount >= 2);
        if (q) list = list.filter(d => (d.cinema + d.hall).toLowerCase().includes(q));
        this.filtered = list.slice().sort((a, b) =>
            (b.lastDate || '').localeCompare(a.lastDate || '') ||
            (b.visitCount - a.visitCount) ||
            a.hall.localeCompare(b.hall, 'zh') ||
            a.cinema.localeCompare(b.cinema, 'zh'));
        document.getElementById('stat-current').textContent = this.filtered.length;
        this.renderFilterTags();
        this.renderedCount = this.BATCH;
        this.renderCards();
        // 首批渲染后哨兵可能已在视口内（IO 回调不可靠时靠这里补载）
        this.maybeLoadMore();
        this.updateUrlParams();
    }

    renderFilterTags() {
        const wrap = document.getElementById('seats-filter-info');
        const tags = document.getElementById('seats-filter-tags');
        const featName = { rated: '有评价', wplus: 'W+ 厅', multi: '到访≥2次' };
        const parts = [];
        if (this.filters.cinema) parts.push(['cinema', this.filters.cinema]);
        if (this.filters.hall) parts.push(['hall', this.filters.hall]);
        if (this.filters.feature) parts.push(['feature', featName[this.filters.feature]]);
        if (this.filters.search.trim()) parts.push(['search', '“' + this.filters.search.trim() + '”']);
        if (!parts.length) { wrap.style.display = 'none'; return; }
        tags.innerHTML = '';
        for (const [kind, label] of parts) {
            const t = document.createElement('span');
            t.className = 'filter-tag';
            t.innerHTML = escapeHtml(label) + ' <button class="filter-tag-remove" aria-label="移除">×</button>';
            t.querySelector('button').addEventListener('click', () => {
                if (kind === 'search') {
                    this.filters.search = '';
                    document.getElementById('seats-search-input').value = '';
                } else {
                    this.filters[kind] = null;
                }
                this.onFilterChange();
            });
            tags.appendChild(t);
        }
        wrap.style.display = 'flex';
    }

    clearAllFilters() {
        this.filters = { cinema: null, hall: null, feature: null, search: '' };
        document.getElementById('seats-search-input').value = '';
        this.onFilterChange();
    }

    /* ================= 卡片瀑布流 + 懒加载 ================= */

    bindToolbar() {
        // 搜索（防抖 200ms）
        let searchTimer = null;
        document.getElementById('seats-search-input').addEventListener('input', e => {
            clearTimeout(searchTimer);
            searchTimer = setTimeout(() => {
                this.filters.search = e.target.value;
                this.applyFilters();
            }, 200);
        });
        // 高级筛选展开/收起
        document.getElementById('seats-adv-toggle').addEventListener('click', () => {
            document.getElementById('seats-adv-options').classList.toggle('collapsed');
        });
        // 清除所有
        document.getElementById('seats-clear-filter').addEventListener('click', () => this.clearAllFilters());
        // 懒加载哨兵
        this.sentinelObserver = new IntersectionObserver(entries => {
            for (const en of entries) {
                if (en.isIntersecting) this.maybeLoadMore();
            }
        }, { rootMargin: '300px' });
        this.sentinelObserver.observe(document.getElementById('seats-sentinel'));
        // 兜底：滚动帧直接查哨兵位置。Safari 冻结后台标签页时会停发
        // IntersectionObserver 回调（含初始回调），只依赖 IO 的页面在用户
        // 回到标签页拖到底部时会永久卡在"加载更多"。
        let scrollRaf = 0;
        window.addEventListener('scroll', () => {
            if (scrollRaf) return;
            scrollRaf = requestAnimationFrame(() => { scrollRaf = 0; this.maybeLoadMore(); });
        }, { passive: true });
        // 视口尺寸变化后主动补载：大屏/放大窗口时内容可能不溢出（无滚动条），
        // 哨兵持续处于视口内、交叉状态不变化，IntersectionObserver 不会再触发
        window.addEventListener('resize', () => {
            clearTimeout(this._resizeTimer);
            this._resizeTimer = setTimeout(() => this.maybeLoadMore(), 150);
        });
        // 弹窗
        document.getElementById('hall-detail-close').addEventListener('click', () => this.closeHallModal());
        document.getElementById('hall-detail-overlay').addEventListener('click', e => {
            if (e.target.id === 'hall-detail-overlay') this.closeHallModal();
        });
        document.addEventListener('keydown', e => {
            if (e.key !== 'Escape') return;
            // 二层票据窗口打开时先关它，再关影厅窗口
            if (this.ticketWindowOpen()) this.closeTicketDetail();
            else if (this.modalOpen()) this.closeHallModal();
        });
    }

    renderCards() {
        const container = document.getElementById('seats-masonry');
        const sentinel = document.getElementById('seats-sentinel');
        if (this.masonryDestroy) { this.masonryDestroy(); this.masonryDestroy = null; }
        container.innerHTML = '';
        this.cardEls = [];
        const slice = this.filtered.slice(0, this.renderedCount);
        if (!slice.length) {
            container.innerHTML = '<div class="seats-empty">没有符合条件的影厅</div>';
            container.style.height = 'auto';
            sentinel.style.display = 'none';
            return;
        }
        for (const d of slice) {
            const card = this.createHallCard(d);
            container.appendChild(card);
            this.cardEls.push(card);
        }
        this.masonryDestroy = MasonryLayout({
            container, items: this.cardEls, columnMinWidth: 340, columnGap: 30
        });
        if (this.renderedCount < this.filtered.length) {
            sentinel.textContent = '加载更多的影厅…';
        } else {
            sentinel.textContent = '— 已加载全部 ' + this.filtered.length + ' 个影厅 —';
        }
        sentinel.style.display = 'block';
    }

    /** 哨兵仍在视口内（含 300px 预载余量）就继续加载。
     *  IntersectionObserver 只在交叉状态"变化"时触发：大屏上首批渲染后哨兵
     *  仍留在视口内（状态没变）→ 回调不再来，而内容又不溢出、没有滚动条，
     *  于是卡在"加载更多"。这里主动循环补载直到哨兵移出余量范围或全部加载。 */
    maybeLoadMore() {
        const sentinel = document.getElementById('seats-sentinel');
        while (this.renderedCount < this.filtered.length) {
            const r = sentinel.getBoundingClientRect();
            if (r.bottom > window.innerHeight + 300) break;
            this.renderedCount = Math.min(this.renderedCount + this.BATCH, this.filtered.length);
            this.renderCards();
        }
    }

    createHallCard(d) {
        const card = document.createElement('article');
        card.className = 'hall-card';
        card.dataset.key = d.key;
        card.setAttribute('role', 'button');
        card.tabIndex = 0;
        card.innerHTML =
            '<div class="hall-card-head">' +
            '<div class="hall-card-title">' + escapeHtml(d.label) +
            '</div>' +
            '<div class="hall-card-cinema">' + escapeHtml(d.cinema) + '</div>' +
            '</div>' +
            '<div class="hall-card-map">' + this.buildMiniMapHTML(d) + '</div>' +
            '<div class="hall-card-foot">' +
            '<span class="hall-card-stat">🎬 观影 ' + d.visitCount + ' 次</span>' +
            (d.ratedCount ? '<span class="hall-card-stat rated">⭐ ' + d.ratedCount + ' 座有评价</span>' : '') +
            (d.lastDate ? '<span class="hall-card-date">' + d.lastDate.slice(0, 10) + '</span>' : '') +
            '</div>';
        card.addEventListener('click', () => this.openHallModal(d.key));
        card.addEventListener('keydown', e => {
            if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); this.openHallModal(d.key); }
        });
        return card;
    }

    /**
     * 座位图主体 HTML（迷你图与完整图共用）。
     * 返回 { body, zoneNameList, ruleZoneIdx, zones }
     */
    buildMapBody(d) {
        const h = d.hallObj;
        const norm = d.norm;
        const layout = this.cfg.halls[h.key] || {};
        const zones = layout.zones || null;
        const seatNotes = layout.seatNotes || {};
        // 分区颜色绑定分区名（官方样式：特惠区=红边/普通区=黄边/优选区=浅蓝边），
        // 不再按"本厅 rules 出现顺序"取色——否则同一分区在不同厅会拿到不同颜色
        // （如优选区写成显式规则时变绿框）。自定义分区名按出现顺序取绿/紫边。
        const ruleZoneIdx = new Map();
        const zoneNameList = [];
        if (zones) {
            const canon = { '特惠区': 'zone-0', '普通区': 'zone-1', '优选区': 'zone-base', 'W+专享区': 'zone-wplus' };
            let extraZone = 2;
            const assignZone = name => {
                if (ruleZoneIdx.has(name)) return;
                ruleZoneIdx.set(name, canon[name] || ('zone-' + (extraZone++)));
                zoneNameList.push(name);
            };
            (zones.rules || []).forEach(r => assignZone(r.name));
            if (zones.default) assignZone(zones.default);
        }
        // 到访座位按 (排索引, 座号) 索引
        const visitIdx = new Map();
        norm.rows.forEach((r, idx) => {
            for (const seat of h.seats.values()) {
                if (r.name === String(seat.row) && r.seats.includes(seat.seat)) {
                    visitIdx.set(idx + '_' + seat.seat, seat);
                }
            }
        });
        const hLines = layout.hLines || [];
        const disabledPos = layout.disabled || {};
        const maintPos = layout.maintenance || {};
        const maxLen = Math.max.apply(null, norm.rows.map(r => r.seats.length));
        let body = '<div class="seat-flexmap">';
        norm.rows.forEach((r, idx) => {
            if (norm.hAisles.includes(idx + 1)) body += '<div class="seat-haisle"></div>';
            if (hLines.includes(idx + 1)) body += '<div class="seat-hrefline"></div>';
            body += '<div class="seat-frow"><div class="seat-rowlabel">' + escapeHtml(r.name) + '</div>';
            // 短排补位：梯形厅默认居中；align:left/right 时左/右对齐（如后排与前排最左/最右对齐）
            const extra = maxLen - r.seats.length;
            let padL, padR;
            if (layout.align === 'left') { padL = 0; padR = extra; }
            else if (layout.align === 'right') { padL = extra; padR = 0; }
            else { padL = Math.floor(extra / 2); padR = extra - padL; }
            for (let i = 0; i < padL; i++) body += '<div class="seat-cell spacer"></div>';
            r.seats.forEach((sn, ci) => {
                const pos = ci + 1;
                if (!sn) {
                    if ((disabledPos[r.name] || []).includes(pos)) {
                        body += '<div class="seat-cell disabled" title="无障碍座（轮椅位）">♿</div>';
                    } else {
                        body += '<div class="seat-cell spacer" title="无座位"></div>';
                    }
                } else if ((maintPos[r.name] || []).includes(pos)) {
                    // 维修座底色保持维修灰，边框跟所属分区走
                    const mn = this.zoneNameOf(zones, r, sn, pos);
                    const mz = mn == null ? '' : ' ' + (ruleZoneIdx.get(mn) || 'zone-base');
                    body += '<div class="seat-cell maintenance' + mz + '" title="维修中">修</div>';
                } else {
                    const seat = visitIdx.get(idx + '_' + sn);
                    const spLabel = norm.special[r.name + '-' + sn];
                    if (seat) {
                        const cls = seatNotes[seat.row + '-' + seat.seat] ? 'seat-cell reviewed' : 'seat-cell visited';
                        if (spLabel) {
                            // 特殊座优先于价格分区：不挂分区边框，保留到访次数
                            body += '<div class="' + cls + ' ' + this.specialClsOf(spLabel) + '" data-key="' + seat.row + '_' + seat.seat + '" title="' + escapeHtml(spLabel) + ' · 坐过 ' + seat.visits.length + ' 次">' + seat.visits.length + '</div>';
                        } else {
                            const zn = this.zoneNameOf(zones, r, sn, pos);
                            const zcls = zn == null ? '' : ' ' + (ruleZoneIdx.get(zn) || 'zone-base');
                            body += '<div class="' + cls + zcls + '" data-key="' + seat.row + '_' + seat.seat + '" title="坐过 ' + seat.visits.length + ' 次">' + seat.visits.length + '</div>';
                        }
                    } else if (spLabel) {
                        body += '<div class="seat-cell ' + this.specialClsOf(spLabel) + '" title="' + escapeHtml(spLabel) + '"></div>';
                    } else {
                        const zn = this.zoneNameOf(zones, r, sn, pos);
                        const zcls = zn == null ? '' : ' ' + (ruleZoneIdx.get(zn) || 'zone-base');
                        body += '<div class="seat-cell empty' + zcls + '"></div>';
                    }
                }
                if (norm.vAisles.includes(pos)) body += '<div class="seat-vaile"></div>';
            });
            for (let i = 0; i < padR; i++) body += '<div class="seat-cell spacer"></div>';
            body += '</div>';
        });
        body += '</div>';
        return { body, zoneNameList, ruleZoneIdx, zones };
    }

    buildMiniMapHTML(d) {
        const { body } = this.buildMapBody(d);
        // 银幕+座位图同宽居中（stage 宽=内容宽），银幕 100% 即对齐座位区
        return '<div class="seat-stage"><div class="seat-screen"><span>银幕</span></div>' + body + '</div>';
    }

    buildLegend(d, zoneNameList, ruleZoneIdx) {
        const layout = this.cfg.halls[d.key] || {};
        const maintPos = layout.maintenance || {};
        let legend = '<div class="seat-legend">' +
            '<span class="legend-item"><i class="legend-swatch visited"></i>坐过</span>' +
            '<span class="legend-item"><i class="legend-swatch reviewed"></i>有评价</span>';
        const specialVals = Array.from(new Set(Object.values(d.norm.special || {})));
        if (specialVals.length) {
            legend += '<span class="legend-item"><i class="legend-swatch special-alt"></i>' + escapeHtml(specialVals.join('/')) + ' 座</span>';
        }
        if (Object.keys(maintPos).length) {
            legend += '<span class="legend-item"><i class="legend-swatch maintenance"></i>维修中</span>';
        }
        for (const name of zoneNameList) {
            const sw = ruleZoneIdx.get(name) || 'zone-base';
            legend += '<span class="legend-item"><i class="legend-swatch ' + sw + '"></i>' + escapeHtml(name) + '</span>';
        }
        legend += '</div>';
        return legend;
    }

    /* ================= 影厅详情弹窗（完整座位图） ================= */

    modalOpen() {
        return document.getElementById('hall-detail-overlay').classList.contains('active');
    }

    openHallModal(key) {
        if (!this.halls.has(key)) return;
        const d = this.hallData.find(x => x.key === key);
        if (!d) return;
        this.currentKey = key;
        this.renderModalMap(d);
        document.getElementById('hall-detail-overlay').classList.add('active');
        document.body.style.overflow = 'hidden';
    }

    closeHallModal() {
        this.closeTicketDetail();
        document.getElementById('hall-detail-overlay').classList.remove('active');
        document.body.style.overflow = '';
        if (this._mapResizeObserver) this._mapResizeObserver.disconnect();
        this.hideTooltip();
    }

    renderModalMap(d) {
        const h = d.hallObj;
        const { body, zoneNameList, ruleZoneIdx } = this.buildMapBody(d);
        const header = '<div class="seat-map-header">' +
            '<div class="seat-map-title">' + escapeHtml(d.label) + '</div>' +
            '<div class="seat-map-sub">' + escapeHtml(h.cinema) + ' · ' + h.seats.size + ' 个座位坐过' +
            (d.inferred ? ' · 排布按见过的最大座号估算' : '') + '</div></div>';
        const hallNote = (this.cfg.halls[d.key] || {}).note;
        const content = document.getElementById('hall-detail-content');
        content.innerHTML = header + (hallNote ? '<div class="seat-map-note">' + escapeHtml(hallNote) + '</div>' : '') + '<div class="seat-stage"><div class="seat-screen"><span>银幕</span></div>' + body + '</div>' + this.buildLegend(d, zoneNameList, ruleZoneIdx) + this.buildVisitLog(h);
        this.bindSeatEvents(content);
        this.bindVisitLogClicks(content, h);
        this.renderCenterline(content, d);
        // 座位尺寸 --seat-size 是 vw 单位：窗口缩放时座位重排，中线需随布局尺寸变化重定位
        if (this._mapResizeObserver) this._mapResizeObserver.disconnect();
        const wrapEl = content.querySelector('.seat-flexmap');
        if (wrapEl && d.norm && d.norm.center != null && typeof ResizeObserver !== 'undefined') {
            this._mapResizeObserver = new ResizeObserver(() => this.renderCenterline(content, d));
            this._mapResizeObserver.observe(wrapEl);
        }
        content.scrollTop = 0;
    }

    /** 观影记录列表（座位图下方）：该厅全部电影票，按日期倒序，卡片样式与影评页观影记录一致 */
    buildVisitLog(h) {
        const list = h.tickets || [];
        if (!list.length) return '';
        const sorted = [...list].sort((a, b) => (b.date || '').localeCompare(a.date || ''));
        let html = '<div class="seat-visitlog">';
        html += '<h3 class="detail-tickets-title">观影记录（共' + sorted.length + '次）</h3>';
        html += '<div class="detail-tickets-grid">';
        for (const t of sorted) {
            const title = escapeHtml(t.title || '未命名影片');
            const clickable = t.subjectId ? ' clickable' : '';
            const dataAttr = t.subjectId ? ' data-subject-id="' + escapeHtml(t.subjectId) + '"' : '';
            html += '<div class="detail-ticket-card' + clickable + '" data-vkey="' + escapeHtml((t.date || '') + '|' + (t.title || '')) + '"' + dataAttr + '>';
            // 票据缩略图：有票根图用图，无图 🎬 占位
            if (t.images && t.images.length > 0) {
                html += '<div class="detail-ticket-thumb"><img src="' + escapeHtml(t.images[0]) + '" alt="' + title + '" loading="lazy">';
                if (t.images.length > 1) html += '<span class="detail-ticket-img-count">' + t.images.length + '</span>';
                html += '</div>';
            } else {
                html += '<div class="detail-ticket-thumb detail-ticket-no-img"><span>🎬</span></div>';
            }
            html += '<div class="detail-ticket-info">';
            html += '<div class="detail-ticket-title" title="' + title + '">' + title + '</div>';
            if (t.date) html += '<div class="detail-ticket-date">' + escapeHtml(String(t.date).slice(0, 16)) + '</div>';
            if (t.location) html += '<div class="detail-ticket-loc">' + escapeHtml(t.location) + '</div>';
            if (Array.isArray(t.seat) && t.seat.length) html += '<div>💺 ' + escapeHtml(t.seat.join(' / ')) + '</div>';
            if (t.price != null) html += '<div>💰 ¥' + Number(t.price).toFixed(2) + '</div>';
            if (t.platform) html += '<div>🎫 ' + escapeHtml(t.platform) + '</div>';
            html += '</div>';
            if (t.note) html += '<div class="detail-ticket-note">' + escapeHtml(t.note) + '</div>';
            html += '</div>';
        }
        html += '</div></div>';
        return html;
    }

    /** 观影记录卡片点击：票带 subjectId 时整卡可点，当前页打开二层票据详情窗口（与影评页同款） */
    bindVisitLogClicks(content, h) {
        content.querySelectorAll('.detail-ticket-card.clickable').forEach(card => {
            card.addEventListener('click', e => {
                e.stopPropagation();
                const id = card.dataset.subjectId;
                if (!id) return;
                const t = (h.tickets || []).find(x => x.subjectId === id);
                if (t) this.openTicketDetail(t);
            });
        });
    }

    /* ================= 票据详情窗口（二层，叠在影厅窗口之上） ================= */

    ticketWindowOpen() {
        const overlay = document.getElementById('hall-ticket-detail-overlay');
        return overlay ? overlay.classList.contains('active') : false;
    }

    /**
     * 打开票据详情窗口（二层，结构/样式与影评页观影记录窗口一致，CSS 共用 tickets.css）
     */
    openTicketDetail(ticket) {
        const overlay = document.getElementById('hall-ticket-detail-overlay');
        const content = document.getElementById('hall-ticket-detail-content');
        if (!overlay || !content) return;

        const title = ticket.title || '';
        const images = ticket.images || [];

        let html = '';

        // 图片区域（大图查看，支持多图切换）
        if (images.length > 0) {
            html += '<div class="detail-image-section">';
            html += '<div class="detail-image-wrapper">';
            html += '<div class="detail-image-track">';
            images.forEach((src) => {
                html += `<div class="detail-image-slide"><img src="${src}" alt="${title}" /></div>`;
            });
            html += '</div>';
            if (images.length > 1) {
                html += `<button class="detail-arrow detail-prev" aria-label="上一张">‹</button>`;
                html += `<button class="detail-arrow detail-next" aria-label="下一张">›</button>`;
                html += '<div class="detail-dots">';
                images.forEach((_, i) => {
                    html += `<span class="detail-dot${i === 0 ? ' active' : ''}"></span>`;
                });
                html += '</div>';
                html += `<span class="detail-image-count">1/${images.length}</span>`;
            }
            html += '</div>';
            html += '</div>';
        }

        // 信息区域
        html += '<div class="detail-info-section">';
        const dateStr = ticket.date ? String(ticket.date).substring(0, 16).replace('T', ' ') : '';
        if (dateStr) html += `<div class="detail-date">${dateStr}</div>`;
        html += `<h2 class="detail-title">${escapeHtml(title)}</h2>`;
        html += '<div class="detail-meta">';
        const seatCount = (ticket.seat || []).length;
        if (ticket.location) html += `<span class="detail-meta-item">${escapeHtml(ticket.location)}</span>`;
        if (ticket.hall) html += `<span class="detail-meta-item">🎬 ${escapeHtml(ticket.hall)}</span>`;
        if (ticket.seat && ticket.seat.length) html += `<span class="detail-meta-item">💺 ${escapeHtml(ticket.seat.join(' / '))}</span>`;
        if (ticket.price != null) {
            const priceStr = seatCount > 1 ? `¥${Number(ticket.price).toFixed(2)}（共${seatCount}张）` : `¥${Number(ticket.price).toFixed(2)}`;
            html += `<span class="detail-meta-item">💰 ${priceStr}</span>`;
        }
        if (ticket.platform) html += `<span class="detail-meta-item">🎫 ${escapeHtml(ticket.platform)}</span>`;
        html += '</div>';
        html += '</div>';

        // 跨页跳转：票据收藏（已在座位页，故不挂影厅座位图链接）
        html += '<div class="detail-crosslinks">';
        const date8 = String(ticket.date || '').substring(0, 10).replace(/-/g, '');
        if (date8) html += `<a class="detail-crosslink" href="tickets.html?open=${encodeURIComponent(date8 + '_' + title)}">🎫 在票据收藏中查看</a>`;
        html += '</div>';

        content.innerHTML = html;
        overlay.classList.add('active');
        this.hideTooltip();
        this.bindHallTicketDetailClose();
        if (images.length > 1) this.bindTicketDetailSlider(content, images.length);
    }

    /**
     * 关闭票据详情窗口（二层）
     */
    closeTicketDetail() {
        const overlay = document.getElementById('hall-ticket-detail-overlay');
        if (!overlay) return;
        overlay.classList.remove('active');
        const content = document.getElementById('hall-ticket-detail-content');
        if (content) content.innerHTML = '';
    }

    /**
     * 绑定票据窗口关闭事件（全局只绑一次：× 按钮 + 点遮罩空白处）
     */
    bindHallTicketDetailClose() {
        if (this._ticketDetailCloseBound) return;
        this._ticketDetailCloseBound = true;
        const overlay = document.getElementById('hall-ticket-detail-overlay');
        const closeBtn = document.getElementById('hall-ticket-detail-close');
        if (closeBtn) {
            closeBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                this.closeTicketDetail();
            });
        }
        if (overlay) {
            overlay.addEventListener('click', (e) => {
                if (e.target === overlay) this.closeTicketDetail();
            });
        }
    }

    /**
     * 绑定票据详情窗口图片的多图切换
     */
    bindTicketDetailSlider(wrapper, total) {
        const track = wrapper.querySelector('.detail-image-track');
        const dots = wrapper.querySelectorAll('.detail-dot');
        const prevBtn = wrapper.querySelector('.detail-prev');
        const nextBtn = wrapper.querySelector('.detail-next');
        const countLabel = wrapper.querySelector('.detail-image-count');
        let currentIndex = 0;

        const showSlide = (index) => {
            currentIndex = (index + total) % total;
            if (track) track.style.transform = `translateX(-${currentIndex * 100}%)`;
            dots.forEach((dot, i) => dot.classList.toggle('active', i === currentIndex));
            if (countLabel) countLabel.textContent = `${currentIndex + 1}/${total}`;
        };

        if (prevBtn) prevBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            showSlide(currentIndex - 1);
        });
        if (nextBtn) nextBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            showSlide(currentIndex + 1);
        });

        // 触摸滑动
        let startX = 0;
        let isDragging = false;
        if (track) {
            track.addEventListener('touchstart', (e) => {
                startX = e.touches[0].clientX;
                isDragging = true;
            }, { passive: true });
            track.addEventListener('touchend', (e) => {
                if (!isDragging) return;
                isDragging = false;
                const diff = startX - e.changedTouches[0].clientX;
                if (Math.abs(diff) > 30) {
                    showSlide(diff > 0 ? currentIndex + 1 : currentIndex - 1);
                }
            }, { passive: true });
        }
    }

    /** 悬停座位格时，点亮该座对应观影记录的卡片（按 日期|片名 匹配，一票多座共享同一张卡） */
    glowVisitCards(cell, on) {
        const h = this.halls.get(this.currentKey);
        const seat = h && h.seats.get(cell.dataset.key);
        const content = document.getElementById('hall-detail-content');
        if (!seat || !content) return;
        const keys = new Set(seat.visits.map(v => v.date + '|' + v.title));
        content.querySelectorAll('.detail-ticket-card[data-vkey]').forEach(card => {
            if (keys.has(card.dataset.vkey)) card.classList.toggle('seat-glow', on);
        });
    }

    /** 银幕中线：center 为位置坐标（N.5 = 虚线落在第 N 列与第 N+1 列之间，按最宽排计）。
     *  直接在最宽排取该间隙两座真实边缘定位——不做 pitch 外推、不用 getBoundingClientRect
     *  （后者受弹窗 scale(0.9→1) 过渡影响，会在缩放态量到 0.9 倍坐标，致中线恒定偏左）。
     *  offsetLeft 是布局坐标，与中线 left 同处 flexmap 局部系，任意缩放下都随座位对齐。
     *  位置由数据（虚线实际所在的两列）决定，不假设在 W+ 块正中或几何中心。 */
    renderCenterline(container, d) {
        const norm = d.norm;
        if (norm.center == null) return;
        const wrap = container.querySelector('.seat-flexmap');
        if (!wrap) return;
        // 幂等：窗口缩放等触发重渲染时，先移除旧中线再重放
        const old = wrap.querySelector('.seat-centerline');
        if (old) old.remove();
        // 最宽排（真实座位最多者，梯形厅即无侧边占位的排）——银幕中线按此排列列
        const rows = Array.from(wrap.querySelectorAll('.seat-frow'));
        let widest = null, maxCount = -1;
        for (const row of rows) {
            const n = row.querySelectorAll('.seat-cell:not(.spacer)').length;
            if (n > maxCount) { maxCount = n; widest = row; }
        }
        if (!widest) return;
        const seats = Array.from(widest.querySelectorAll('.seat-cell:not(.spacer)'));
        const c = norm.center;
        const p = Math.floor(c);
        const frac = c - p;
        let x = null;
        // ① 中线恰落在竖过道上：对齐过道中心
        if (norm.vAisles.includes(p) && Math.abs(frac - 0.5) < 0.01 && p >= 1 && p <= seats.length) {
            const aisle = seats[p - 1] && seats[p - 1].nextElementSibling;
            if (aisle && aisle.classList.contains('seat-vaile')) {
                x = aisle.offsetLeft + aisle.offsetWidth / 2;
            }
        }
        // ② 座位中心（frac≈0/1）或第 p 列与第 p+1 列之间的间隙中心（frac≈0.5）
        if (x == null) {
            if (frac < 0.01 && p >= 1 && p <= seats.length) {
                x = seats[p - 1].offsetLeft + seats[p - 1].offsetWidth / 2;
            } else if (frac > 0.99 && p + 1 >= 1 && p + 1 <= seats.length) {
                x = seats[p].offsetLeft + seats[p].offsetWidth / 2;
            } else if (p >= 1 && p < seats.length) {
                const a = seats[p - 1], b = seats[p];
                x = (a.offsetLeft + a.offsetWidth + b.offsetLeft) / 2;
            }
        }
        if (x == null) return;
        const line = document.createElement('div');
        line.className = 'seat-centerline';
        line.style.left = x + 'px';
        wrap.appendChild(line);
    }

    /* ================= 座位提示框 ================= */

    createTooltip() {
        this.tooltip = document.createElement('div');
        this.tooltip.className = 'seat-tooltip';
        this.tooltip.style.display = 'none';
        document.body.appendChild(this.tooltip);
        document.addEventListener('click', (e) => {
            if (this.tooltip.style.display === 'block' &&
                !this.tooltip.contains(e.target) &&
                !e.target.closest('.seat-cell')) {
                this.hideTooltip();
            }
        });
    }

    bindSeatEvents(area) {
        const cells = area.querySelectorAll('.seat-cell.visited, .seat-cell.reviewed');
        cells.forEach(cell => {
            cell.addEventListener('mouseenter', e => {
                this.showTooltip(cell, e.clientX, e.clientY);
                this.glowVisitCards(cell, true);
            });
            cell.addEventListener('mousemove', e => this.moveTooltip(e.clientX, e.clientY));
            cell.addEventListener('mouseleave', () => {
                this.hideTooltip();
                this.glowVisitCards(cell, false);
            });
            cell.addEventListener('click', e => {
                e.stopPropagation();
                if (this.tooltipFor === cell && this.tooltip.style.display === 'block') {
                    this.hideTooltip();
                } else {
                    this.showTooltip(cell, e.clientX, e.clientY);
                }
            });
        });
    }

    showTooltip(cell, x, y) {
        const h = this.halls.get(this.currentKey);
        const seat = h.seats.get(cell.dataset.key);
        if (!seat || !this.tooltip) return;
        let title = seat.row + '排' + seat.seat + '座';
        const layout = this.cfg.halls[h.key] || {};
        const sp = (layout.special || {})[seat.row + '-' + seat.seat];
        if (sp) title += ' · ' + sp;
        if (layout.zones && !sp) {
            let row = null;
            if (Array.isArray(layout.rows) && layout.rows.length) {
                row = layout.rows.find(r => String(r.name) === String(seat.row));
            } else if (typeof layout.rows === 'number' && Array.isArray(layout.seats)) {
                row = { name: String(seat.row), seats: layout.seats };
            }
            if (row) {
                const pos = row.seats.indexOf(seat.seat) + 1;
                if (pos > 0) {
                    const zn = this.zoneNameOf(layout.zones, row, seat.seat, pos);
                    if (zn) title += ' · ' + zn;
                }
            }
        }
        let html = '<div class="seat-tooltip-title">' + escapeHtml(title) + '</div>';
        const seatNote = (layout.seatNotes || {})[seat.row + '-' + seat.seat];
        if (seatNote) html += '<div class="seat-tooltip-seatnote">座位评价：' + escapeHtml(seatNote) + '</div>';
        html += '<div class="seat-tooltip-visits">';
        for (const v of seat.visits) {
            const dateTxt = v.date ? v.date.slice(0, 10) : '';
            if (v.subjectId) {
                html += '<div class="seat-tooltip-visit">' + dateTxt + ' <a href="reviews.html?open=' +
                    encodeURIComponent(v.subjectId) + '">' + escapeHtml(v.title || '影评') + '</a></div>';
            } else {
                html += '<div class="seat-tooltip-visit">' + dateTxt +
                    (v.title ? ' ' + escapeHtml(v.title) : '') + '</div>';
            }
        }
        html += '</div>';
        this.tooltip.innerHTML = html;
        this.tooltip.style.display = 'block';
        this.tooltipFor = cell;
        this.moveTooltip(x, y);
    }

    moveTooltip(x, y) {
        if (!this.tooltip || this.tooltip.style.display === 'none') return;
        const pad = 14;
        const r = this.tooltip.getBoundingClientRect();
        let left = x + pad, top = y + pad;
        if (left + r.width > window.innerWidth - 8) left = x - r.width - pad;
        if (top + r.height > window.innerHeight - 8) top = y - r.height - pad;
        this.tooltip.style.left = Math.max(8, left) + 'px';
        this.tooltip.style.top = Math.max(8, top) + 'px';
    }

    hideTooltip() {
        if (this.tooltip) this.tooltip.style.display = 'none';
        this.tooltipFor = null;
    }
}

document.addEventListener('DOMContentLoaded', () => {
    new SeatsManager().init();
});
