const QQ_GROUP = '284525159';
const FEEDBACK_EMAIL = '623263325@qq.com';

function esc(v) {
  return String(v ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

async function copyText(text, doc, container) {
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // fallback
  }
  if (!container?.isConnected) return false;
  try {
    const ta = doc.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.left = '-9999px';
    container.appendChild(ta);
    ta.select();
    const ok = doc.execCommand('copy');
    container.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

function buildDiagnostics(snap) {
  const st = snap?.stats || {};
  return [
    `coopani-world-keepsake-memory v${snap?.version || '0.1.2'}`,
    `fts=${Boolean(st.ftsAvailable)} active=${st.totalActive ?? 0} links=${st.linksCount ?? 0}`,
    `openCommits=${st.openCommitments ?? 0} pendingAudits=${st.pendingAudits ?? 0} coldArchived=${st.coldArchivedCount ?? 0}`,
  ].join('\n');
}

function buildSuggestionTemplate(snap, isZh) {
  const ver = snap?.version || '0.1.2';
  if (isZh) {
    return [
      `【建议/反馈】拾光手账（coopani-world-keepsake-memory）v${ver}`,
      '- 使用场景：（例如：希望从某某扩展汇总更多线索，或承诺提醒节奏调整）',
      '- 期望效果：（描述希望新增或改进的功能 / 召回方式 / 面板视图）',
      '- 补充说明：（如当前是否开启外部 Embedding 或聚合了哪些扩展）',
    ].join('\n');
  }
  return [
    `[Feedback] Keepsake Memory (coopani-world-keepsake-memory) v${ver}`,
    '- Use case:',
    '- Expected improvement:',
    '- Additional notes:',
  ].join('\n');
}

export default {
  panels: {
    main: {
      mount(ctx) {
        const doc = ctx.root.ownerDocument;
        const isZh = !ctx.language || String(ctx.language).startsWith('zh');
        ctx.root.replaceChildren();
        const root = doc.createElement('div');
        root.className = 'km-root';
        ctx.root.appendChild(root);

        let snap = null;
        let lastJson = '';
        let errMsg = '';
        let activeView = 'timeline';
        let searchQuery = '';
        let searchResults = null;
        let feedback = '';
        let detailsOpen = false;
        let refreshing = false;
        const expandedIds = new Set();
        const copyGenByKey = new Map();

        function flashBtn(btn, key, copiedLabel, restoreLabel) {
          const gen = (copyGenByKey.get(key) || 0) + 1;
          copyGenByKey.set(key, gen);
          btn.textContent = copiedLabel;
          ctx.timeout(() => {
            if (!ctx.signal.aborted && copyGenByKey.get(key) === gen && btn.isConnected) {
              btn.textContent = restoreLabel;
            }
          }, 1800);
        }

        function renderTimeline() {
          const items = searchResults ? searchResults.map((r) => r.item) : (snap.timeline || []);
          return `
            <div class="km-card">
              <p class="km-section-desc">${isZh
                ? '用途：按时间倒序回顾跨扩展汇聚来的伴侣记忆。「混合检索」同时用 FTS5 关键词与本地 Int8 向量打分；「立即聚合」手动扫一遍各扩展新动态；「沉淀整理」手工跑一遍夜间洞察提炼与自动织网。'
                : 'Timeline controls: hybrid search (keyword + vector), immediate cross-world sync, and manual dreamer consolidation.'}</p>
              <div class="km-row">
                <input type="text" class="km-input" data-role="search-input" value="${esc(searchQuery)}" placeholder="${isZh ? '搜城市、歌曲、约定、或交接关键词…' : 'Search city, song, promise...'}" />
                <button type="button" class="km-btn" data-action="search">${isZh ? '混合检索' : 'Search'}</button>
                ${searchResults ? `<button type="button" class="km-btn km-btn-ghost" data-action="clear-search">${isZh ? '恢复时间轴' : 'Reset'}</button>` : ''}
                <button type="button" class="km-btn km-btn-ghost" data-action="ingest-now">${isZh ? '立即聚合' : 'Sync Now'}</button>
                <button type="button" class="km-btn km-btn-ghost" data-action="dreamer-now">${isZh ? '沉淀整理' : 'Consolidate'}</button>
              </div>
            </div>

            <div class="km-card">
              <p class="km-section-desc">${isZh
                ? '单条操作说明：「点亮星标」可让重要记忆豁免遗忘衰减、永久保持高优先级；「原话溯源」可展开查看入库前的原始摘录。'
                : 'Pin marks a memory as never-fading; View Quote shows the original excerpt before summarization.'}</p>
              ${items.length === 0 ? `<p class="km-muted">${isZh ? '暂无符合条件的记忆记录。' : 'No memories yet.'}</p>` : items.map((m) => {
                const isOpen = expandedIds.has(m.id);
                return `
                  <div class="km-item">
                    <div class="km-row" style="justify-content:space-between;">
                      <div>
                        <span class="km-tag">${esc(m.sourceWorld)}</span>
                        <span class="km-tag">${esc(m.kind)}</span>
                        ${m.trustTier === 'external' ? `<span class="km-tag km-tag-ext">external</span>` : ''}
                        ${m.isPinned ? `<span class="km-tag km-tag-warm">★ 永不褪色</span>` : ''}
                        ${m.coldArchived ? `<span class="km-tag">冷归档</span>` : ''}
                        <strong>${esc(m.summary)}</strong>
                      </div>
                      <div class="km-row">
                        <span class="km-muted">${esc(m.recordedAtLocal.slice(0, 16))}</span>
                        <button type="button" class="km-btn km-btn-ghost" data-action="toggle-pin" data-id="${esc(m.id)}" data-pin="${m.isPinned ? '0' : '1'}">${m.isPinned ? '取消星标' : '点亮星标'}</button>
                        ${m.rawQuote ? `<button type="button" class="km-btn km-btn-ghost" data-action="toggle-quote" data-id="${esc(m.id)}">${isOpen ? '收起原话' : '原话溯源'}</button>` : ''}
                      </div>
                    </div>
                    ${isOpen && m.rawQuote ? `<div class="km-quote">${esc(m.rawQuote)}</div>` : ''}
                  </div>
                `;
              }).join('')}
            </div>
          `;
        }

        function renderCommitments() {
          const list = snap.commitments || [];
          return `
            <div class="km-card">
              <p class="km-section-desc">${isZh
                ? '用途：管理你和桌宠之间立下的各种约定。活跃承诺自动豁免遗忘衰减，只在非睡眠窗、非游戏高危期柔和提醒一次。「已兑现」结束本条承诺；「延后24h」顺延到期时间；「温和放下」体面归档不再打扰。'
                : 'Open commitments never decay and nudge gently once outside sleep/danger gates. Fulfill closes, Snooze postpones 24h, Expire archives politely.'}</p>
              ${list.length === 0 ? `<p class="km-muted" style="margin-top:8px;">暂无约定记录。</p>` : list.map((c) => `
                <div class="km-item">
                  <div class="km-row" style="justify-content:space-between;">
                    <div>
                      <span class="km-tag ${c.status === 'open' || c.status === 'reminded_once' ? 'km-tag-warm' : ''}">${esc(c.status)}</span>
                      <span class="km-tag">${esc(c.promiseMaker)}</span>
                      <strong>${esc(c.title)}</strong>
                      <div class="km-muted">到期：${esc(c.dueAtLocal.slice(0, 16))} · 软窗口 ${c.softWindowHours}h</div>
                    </div>
                    ${(c.status === 'open' || c.status === 'reminded_once') ? `
                      <div class="km-row">
                        <button type="button" class="km-btn" data-action="commit-act" data-id="${esc(c.id)}" data-act="fulfill">已兑现</button>
                        <button type="button" class="km-btn km-btn-ghost" data-action="commit-act" data-id="${esc(c.id)}" data-act="snooze">延后24h</button>
                        <button type="button" class="km-btn km-btn-ghost" data-action="commit-act" data-id="${esc(c.id)}" data-act="expire">温和放下</button>
                      </div>
                    ` : ''}
                  </div>
                </div>
              `).join('')}
            </div>
          `;
        }

        function renderGraph() {
          const links = snap.links || [];
          const nodes = snap.graphNodes || [];
          return `
            <div class="km-card">
              <h3 class="km-title" style="font-size:13px;margin-bottom:4px;">情感锚点与星标记忆（${nodes.length} 条）</h3>
              <p class="km-section-desc">${isZh
                ? '用途：集中展示你手动点星的重要事实以及旅行/高光锚点；若某条记忆已成过去（比如换了常驻城市），点「标为过时」即可封口有效期但不删历史。'
                : 'Shows pinned memories and milestone anchors; Mark Outdated closes validity without deleting history.'}</p>
              ${nodes.length === 0 ? `<p class="km-muted">暂无星标或锚点卡片。</p>` : nodes.map((m) => `
                <div class="km-item">
                  <span class="km-tag km-tag-warm">${esc(m.kind)}</span>
                  ${m.isPinned ? `<span class="km-tag">★</span>` : ''}
                  <strong>${esc(m.summary)}</strong>
                  <button type="button" class="km-btn km-btn-ghost" style="margin-left:6px;" data-action="mark-outdated" data-id="${esc(m.id)}">标为过时</button>
                </div>
              `).join('')}
            </div>
            <div class="km-card">
              <h3 class="km-title" style="font-size:13px;margin-bottom:4px;">Zettelkasten 跨扩展关联边（${links.length} 条）</h3>
              <p class="km-section-desc">${isZh
                ? '用途：记录跨来源记忆之间的真实关联（如同一城市、伴听回响、因果或新旧矛盾），用于在聊天召回时自动串联相关前情。'
                : 'Cross-world associations (same_city, echoes_music, contradicts, etc.) used during memory recall.'}</p>
              ${links.length === 0 ? `<p class="km-muted">暂无关联边，可点「沉淀整理」自动织网。</p>` : links.map((l) => `
                <div class="km-item">
                  <span class="km-tag">${esc(l.relation)}</span>
                  <span>${esc(l.srcSummary || l.srcId)} ↔ ${esc(l.peerSummary || l.dstId)}</span>
                  ${l.peerSourceWorld ? `<span class="km-tag">${esc(l.peerSourceWorld)}</span>` : ''}
                </div>
              `).join('')}
            </div>
          `;
        }

        function renderReview() {
          const audits = snap.audits || [];
          return `
            <div class="km-card">
              <p class="km-section-desc">${isZh
                ? '用途：严守零修改 PARTNER.md 主权红线——隐私敏感拦截记录（secret_blocked）、冲突事实裁决（conflict）、外部传书/室友偏好复核（external_bridge_check）与档案同步建议全在这里人工把关。「采纳 / 驳回」决定是否保留或封口，「确认已悉知」消除提醒，「复制档案建议」便于你自行粘贴到工作区档案。'
                : 'Human-in-the-loop audit queue for privacy blocks, conflict resolution, external checks, and read-only PARTNER.md proposals.'}</p>
              ${audits.length === 0 ? `<p class="km-muted" style="margin-top:8px;">审核队列干干净净。</p>` : audits.map((a) => `
                <div class="km-item">
                  <div class="km-row" style="justify-content:space-between;">
                    <div>
                      <span class="km-tag ${a.decision === 'pending' ? 'km-tag-warm' : ''}">${esc(a.issueType)}</span>
                      <span class="km-tag">${esc(a.decision)}</span>
                      <span class="km-muted">${esc(a.createdAtLocal.slice(0, 16))}</span>
                      <div style="margin-top:4px;">${esc(
                        a.issueType === 'conflict' && a.payload?.oldSummary && a.payload?.newSummary
                          ? `旧：${a.payload.oldSummary} → 新：${a.payload.newSummary}`
                          : a.issueType === 'secret_blocked' && a.payload?.ruleLabel
                            ? `${a.payload.ruleLabel}${a.payload.redactedPreview ? `（${a.payload.redactedPreview}）` : ''}`
                            : a.payload?.suggestedLine || a.payload?.newSummary || a.payload?.ruleLabel || a.payload?.summary || JSON.stringify(a.payload),
                      )}</div>
                    </div>
                    <div class="km-row">
                      ${a.payload?.suggestedLine ? `<button type="button" class="km-btn km-btn-ghost" data-action="copy-suggestion" data-text="${esc(a.payload.suggestedLine)}">复制档案建议</button>` : ''}
                      ${a.decision === 'pending' && a.issueType === 'secret_blocked' ? `
                        <button type="button" class="km-btn km-btn-ghost" data-action="audit-act" data-id="${esc(a.id)}" data-dec="approved">确认已悉知</button>
                      ` : ''}
                      ${a.decision === 'pending' && a.issueType !== 'secret_blocked' ? `
                        <button type="button" class="km-btn" data-action="audit-act" data-id="${esc(a.id)}" data-dec="approved">采纳</button>
                        <button type="button" class="km-btn km-btn-warm" data-action="audit-act" data-id="${esc(a.id)}" data-dec="rejected">驳回</button>
                      ` : ''}
                    </div>
                  </div>
                </div>
              `).join('')}
            </div>
          `;
        }

        function render() {
          if (ctx.signal.aborted) return;
          if (!snap || snap.error) {
            root.innerHTML = `<div class="km-card"><p class="km-muted">${esc(snap?.error || errMsg || '正在加载拾光手账…')}</p></div>`;
            return;
          }
          const st = snap.stats || {};
          const viewHtml = activeView === 'timeline'
            ? renderTimeline()
            : activeView === 'commitments'
              ? renderCommitments()
              : activeView === 'graph'
                ? renderGraph()
                : renderReview();

          root.innerHTML = `
            <div class="km-header">
              <div class="km-title-wrap">
                <h2 class="km-title">${isZh ? '拾光手账' : 'Keepsake Memory'}</h2>
                <span class="km-ver">v${esc(snap.version)}</span>
                <span class="km-tag">${esc(snap.botName || 'Coopanion')}</span>
              </div>
              <span class="km-tag">${st.ftsAvailable ? 'SQLite WAL + FTS5 + Int8' : 'SQLite WAL + JS回退'}</span>
            </div>

            <div class="km-intro">
              ${isZh
                ? '<strong>这是干什么的：</strong>纯本地伴侣长期记忆与承诺中枢。只读聚合日常对话、交接笔记、鱼生、环游、陪听、僵毁、炉石、传书与双宠等各扩展线索，支持混合检索引入联想与三不打扰承诺提醒；绝不私自修改 <code>workspace/</code> 人设文件。'
                : '<strong>What this does:</strong> Local long-term companion memory & commitment hub aggregating clues read-only across worlds without ever modifying workspace/ persona files.'}
            </div>

            ${errMsg ? `<div class="km-card"><div class="km-feedback is-err">${esc(errMsg)}</div></div>` : ''}
            ${feedback ? `<div class="km-feedback" style="margin-bottom:10px;">${esc(feedback)}</div>` : ''}

            <div class="km-stats">
              <div class="km-stat"><div class="km-stat-v">${st.totalActive ?? 0}</div><div class="km-stat-k">活跃记忆卡</div></div>
              <div class="km-stat"><div class="km-stat-v">${st.openCommitments ?? 0}</div><div class="km-stat-k">进行中承诺</div></div>
              <div class="km-stat"><div class="km-stat-v">${st.linksCount ?? 0}</div><div class="km-stat-k">关联星图边</div></div>
              <div class="km-stat"><div class="km-stat-v">${st.pendingAudits ?? 0}</div><div class="km-stat-k">待审与提案</div></div>
            </div>
            <div class="km-hint-bar">
              ${isZh
                ? '指标说明：<strong>活跃记忆卡</strong> 当前可参与对话召回的有效卡片数 · <strong>进行中承诺</strong> 待提醒/未到期约定数 · <strong>关联星图边</strong> 自动织网建立的跨事件联系 · <strong>待审与提案</strong> 需你点击确认的拦截或同步建议数。'
                : 'Metrics: active recallable cards, open commitments, Zettelkasten links, and pending audit proposals.'}
            </div>

            <div class="km-tabs">
              <button type="button" class="km-tab${activeView === 'timeline' ? ' is-active' : ''}" data-view="timeline">今日时光笺</button>
              <button type="button" class="km-tab${activeView === 'commitments' ? ' is-active' : ''}" data-view="commitments">温柔承诺簿</button>
              <button type="button" class="km-tab${activeView === 'graph' ? ' is-active' : ''}" data-view="graph">记忆星图列表</button>
              <button type="button" class="km-tab${activeView === 'review' ? ' is-active' : ''}" data-view="review">审核与隐私抽屉</button>
            </div>

            ${viewHtml}

            <div class="km-card">
              <h3 class="km-title" style="font-size:13px;margin-bottom:4px;">${isZh ? '问题反馈、建议与交流群' : 'Feedback, Suggestions & Community'}</h3>
              <p class="km-section-desc">${isZh
                ? '用途：发现检索遗漏、入库异常或想提新扩展聚合建议时，可先复制脱敏诊断或建议模板，粘贴发到 QQ 交流群或反馈邮箱（不含个人对话原话与本地路径）。'
                : 'Copy sanitized diagnostics or suggestion template and send via QQ group or feedback email.'}</p>
              <div class="km-row">
                <button type="button" class="km-btn" data-action="copy-diag">${isZh ? '复制诊断（报 bug）' : 'Copy Diagnostics'}</button>
                <button type="button" class="km-btn km-btn-ghost" data-action="copy-suggest">${isZh ? '复制建议模板（提意见）' : 'Copy Suggestion Template'}</button>
              </div>
              <div class="km-fb-channels">
                <div class="km-fb-ch">
                  <span class="km-muted">${isZh ? 'QQ 群：' : 'QQ Group: '}<code class="km-inline-code">${QQ_GROUP}</code></span>
                  <button type="button" class="km-btn km-btn-ghost km-btn-xs" data-action="copy-qq">${isZh ? '复制群号' : 'Copy QQ'}</button>
                </div>
                <div class="km-fb-ch">
                  <span class="km-muted">${isZh ? '反馈邮箱：' : 'Email: '}<code class="km-inline-code">${FEEDBACK_EMAIL}</code></span>
                  <button type="button" class="km-btn km-btn-ghost km-btn-xs" data-action="copy-email">${isZh ? '复制邮箱' : 'Copy Email'}</button>
                </div>
              </div>
            </div>

            <details class="km-details"${detailsOpen ? ' open' : ''}>
              <summary>${isZh ? '扩展名旁边那三盏灯怎么看？' : 'Status Lamps Guide'}</summary>
              <div style="margin-top:8px;font-size:12px;">
                <p class="km-muted"><strong>记忆库</strong>：绿灯代表本地 SQLite 与向量缓存正常；红灯表示数据目录不可写。</p>
                <p class="km-muted"><strong>扩展聚合</strong>：绿灯代表正只读收敛鱼生/环游/陪听/僵毁/炉石/交接笔记及事件总线；灰灯表示关闭了自动汇聚。</p>
                <p class="km-muted"><strong>承诺守护</strong>：绿灯代表「非睡眠 + 非游戏高危 + 60 分钟节流」三不打扰门控正常运作。</p>
              </div>
            </details>
          `;
        }

        function syncSearchWithSnap() {
          if (!searchResults || !snap?.timeline) return;
          const byId = new Map(snap.timeline.map((m) => [m.id, m]));
          searchResults = searchResults.map((r) => ({ ...r, item: byId.get(r.item.id) || r.item }));
        }

        async function refresh() {
          if (refreshing || ctx.signal.aborted) return;
          const active = doc.activeElement;
          if (active?.getAttribute?.('data-role') === 'search-input') return;
          refreshing = true;
          try {
            const next = await ctx.invoke('snapshot', []);
            if (ctx.signal.aborted) return;
            const json = JSON.stringify(next);
            if (json === lastJson && errMsg === '') return;
            snap = next;
            lastJson = json;
            errMsg = '';
            syncSearchWithSnap();
          } catch (err) {
            if (ctx.signal.aborted || err?.name === 'AbortError') return;
            errMsg = err instanceof Error ? err.message : String(err);
          } finally {
            refreshing = false;
          }
          if (!ctx.signal.aborted) render();
        }

        root.addEventListener('toggle', (e) => {
          if (e.target instanceof doc.defaultView.HTMLDetailsElement) detailsOpen = e.target.open;
        }, { capture: true, signal: ctx.signal });

        root.addEventListener('input', (e) => {
          if (e.target instanceof doc.defaultView.HTMLInputElement && e.target.getAttribute('data-role') === 'search-input') {
            searchQuery = e.target.value;
          }
        }, { signal: ctx.signal });

        root.addEventListener('click', async (e) => {
          const tabBtn = e.target?.closest?.('button[data-view]');
          if (tabBtn) {
            activeView = tabBtn.getAttribute('data-view');
            render();
            return;
          }
          const btn = e.target?.closest?.('button[data-action]');
          if (!btn || ctx.signal.aborted) return;
          const act = btn.getAttribute('data-action');
          try {
            if (act === 'search') {
              const q = searchQuery.trim();
              if (!q) return;
              const res = await ctx.invoke('recall', [q]);
              if (ctx.signal.aborted) return;
              searchResults = res.items || [];
              feedback = `混合检索「${q}」命中 ${searchResults.length} 条。`;
              errMsg = '';
              render();
            } else if (act === 'clear-search') {
              searchQuery = '';
              searchResults = null;
              feedback = '';
              render();
            } else if (act === 'ingest-now') {
              snap = await ctx.invoke('ingestNow', []);
              if (ctx.signal.aborted) return;
              lastJson = JSON.stringify(snap);
              feedback = `聚合完成（本轮新增 ${snap.lastIngest?.inserted ?? 0} 条）。`;
              errMsg = '';
              render();
            } else if (act === 'dreamer-now') {
              const res = await ctx.invoke('runDreamerNow', []);
              if (ctx.signal.aborted) return;
              snap = res.snapshot;
              lastJson = JSON.stringify(snap);
              feedback = res.outcome?.summaryText || '整理完成。';
              errMsg = '';
              render();
            } else if (act === 'toggle-pin') {
              const targetId = btn.getAttribute('data-id');
              const pinVal = btn.getAttribute('data-pin') === '1';
              snap = await ctx.invoke('togglePin', [targetId, pinVal]);
              if (ctx.signal.aborted) return;
              lastJson = JSON.stringify(snap);
              if (searchResults) {
                searchResults = searchResults.map((r) => (r.item.id === targetId ? { ...r, item: { ...r.item, isPinned: pinVal } } : r));
              }
              errMsg = '';
              render();
            } else if (act === 'mark-outdated') {
              const targetId = btn.getAttribute('data-id');
              snap = await ctx.invoke('markOutdated', [targetId]);
              if (ctx.signal.aborted) return;
              lastJson = JSON.stringify(snap);
              if (searchResults && targetId) {
                searchResults = searchResults.filter((r) => r.item.id !== targetId);
              }
              errMsg = '';
              render();
            } else if (act === 'toggle-quote') {
              const id = btn.getAttribute('data-id');
              if (expandedIds.has(id)) expandedIds.delete(id);
              else expandedIds.add(id);
              render();
            } else if (act === 'commit-act') {
              snap = await ctx.invoke('commitmentAction', [btn.getAttribute('data-id'), btn.getAttribute('data-act')]);
              if (ctx.signal.aborted) return;
              lastJson = JSON.stringify(snap);
              errMsg = '';
              render();
            } else if (act === 'audit-act') {
              snap = await ctx.invoke('resolveAudit', [btn.getAttribute('data-id'), btn.getAttribute('data-dec')]);
              if (ctx.signal.aborted) return;
              lastJson = JSON.stringify(snap);
              errMsg = '';
              render();
            } else if (act === 'copy-suggestion') {
              const ok = await copyText(btn.getAttribute('data-text') || '', doc, root);
              if (!ctx.signal.aborted) {
                flashBtn(btn, 'copy-suggestion', ok ? '已复制 ✓' : '复制失败', '复制档案建议');
              }
            } else if (act === 'copy-diag') {
              const ok = await copyText(buildDiagnostics(snap), doc, root);
              if (!ctx.signal.aborted) {
                flashBtn(btn, 'copy-diag', ok ? (isZh ? '已复制 ✓' : 'Copied ✓') : '复制失败', isZh ? '复制诊断（报 bug）' : 'Copy Diagnostics');
              }
            } else if (act === 'copy-suggest') {
              const ok = await copyText(buildSuggestionTemplate(snap, isZh), doc, root);
              if (!ctx.signal.aborted) {
                flashBtn(btn, 'copy-suggest', ok ? (isZh ? '已复制 ✓' : 'Copied ✓') : '复制失败', isZh ? '复制建议模板（提意见）' : 'Copy Suggestion Template');
              }
            } else if (act === 'copy-qq') {
              const ok = await copyText(QQ_GROUP, doc, root);
              if (!ctx.signal.aborted) {
                flashBtn(btn, 'copy-qq', ok ? (isZh ? '已复制 ✓' : 'Copied ✓') : '复制失败', isZh ? '复制群号' : 'Copy QQ');
              }
            } else if (act === 'copy-email') {
              const ok = await copyText(FEEDBACK_EMAIL, doc, root);
              if (!ctx.signal.aborted) {
                flashBtn(btn, 'copy-email', ok ? (isZh ? '已复制 ✓' : 'Copied ✓') : '复制失败', isZh ? '复制邮箱' : 'Copy Email');
              }
            }
          } catch (err) {
            if (ctx.signal.aborted || err?.name === 'AbortError') return;
            errMsg = err instanceof Error ? err.message : String(err);
            render();
          }
        }, { signal: ctx.signal });

        void refresh();
        ctx.interval(() => {
          void refresh();
        }, 5000);
      },
    },
  },
};
