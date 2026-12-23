// Shared by the Flask and static clients. The scorer decides using unrounded
// values. Display rounding must never turn a failed check into a pass.
const escape = value => String(value).replace(/[&<>'"]/g, c => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", "'": "&#39;", '"': "&quot;",
})[c]);
const percent = p => (p * 100).toFixed(1) + "%";
const ratio = x => x >= 1000 ? "≥ 1000×" : x.toFixed(3) + "×";

export function describeDecision(p) {
  const top = p.results[0];
  const thresholds = p.thresholds;
  const checks = p.decision_checks;
  const gates = [
    { name: "首选概率", key: "tau_abs", value: top.probability, format: percent },
    { name: "首选 / 次选", key: "dom_rival", value: p.rival_dominance_ratio, format: ratio },
    { name: "首选 / 未知来源", key: "dom_u", value: p.unknown_dominance_ratio, format: ratio },
  ].map(({ name, key, value, format }) => {
    const passed = checks?.[key] ?? (value >= thresholds[key]);
    const minimum = format(thresholds[key]);
    const display = format(value);
    const actual = !passed && display === minimum ? "略低于 " + minimum : display;
    return { name, key, actual, minimum, passed };
  });
  const accepted = p.decision === "accept" && !!p.accepted_model;
  const title = accepted ? p.accepted_model_name : "暂不归因";
  const point = p.operating_points?.[p.operating_point]?.label || p.operating_point;
  const failed = gates.filter(g => !g.passed).map(g => g.name);
  const details = [];
  const pair = [top.model, p.runner_up_candidate];
  const competingAstra = pair.includes("gpt-6.2-astra") && pair.includes("gpt-6.3-astra");
  if (!accepted) {
    if (competingAstra) {
      details.push(`两个 Astra 版本合计占 ${percent(top.probability + p.runner_up_probability)}，当前证据不足以确定具体版本。`);
    }
    if (!gates[2].passed) details.push("未知来源的概率较高，单次拒判不能证明模型在库外。");
    if (!gates[1].passed) details.push("前两名过于接近，排名可能随回答变化。");
    if (p.used_outputs < 3) details.push("请补齐三条独立的有效回答，再比较结果。");
  }
  if (competingAstra || (!accepted && pair.includes("gpt-6.3-astra"))) {
    details.push("6.3 的参考样本覆盖 low 至 ultra。相邻版本仍可能混淆，请确认三条回答来自相同型号与推理强度。");
  }
  const summary = [
    `归因结果 ${title} · ${point} · 有效回答 ${p.used_outputs}/3`,
    `库内首选 ${top.model} ${percent(top.probability)}`,
    `库内次选 ${p.runner_up_candidate || "—"} ${percent(p.runner_up_probability)}`,
    `未知来源 ${percent(p.unknown_probability)}`,
    ...gates.map(g => `${g.name} ${g.actual}，最低 ${g.minimum}，${g.passed ? "通过" : "未通过"}`),
    ...p.diagnostics.map((d, i) => `回答 ${i + 1} · ${d.parsed_numbers} 个有效整数 · ${d.accepted ? "计入" : "忽略"}`),
  ].join("\n");
  return { accepted, title, point, gates, failed, details, summary };
}

export function resultMarkup(p, view = describeDecision(p)) {
  const { accepted, title, point, gates, failed, details } = view;
  const api = p.api_test;
  const candidates = [
    ...p.results,
    { model: null, display_name: "未知来源", family_name: "—", probability: p.unknown_probability },
  ].sort((a, b) => b.probability - a.probability);
  return `
    <div class="result-summary">
      <div><span>归因结论</span><strong class="${accepted ? "attributed" : "undecided"}">${escape(title)}</strong></div>
      <div><span>库内首选 · ${percent(p.probability)}</span><strong>${escape(p.prediction_name)}</strong></div>
      <div><span>库内次选 · ${percent(p.runner_up_probability)}</span><strong>${escape(p.results[1]?.display_name || p.runner_up_candidate || "—")}</strong></div>
      <div><span>未知来源</span><strong>${percent(p.unknown_probability)}</strong></div>
    </div>
    <section class="decision-review" aria-label="归因条件">
      <div class="decision-header">
        <strong>${failed.length ? "未通过 · " + failed.join("、") : "三项条件均通过"}</strong>
        <span>${escape(point)} · 有效回答 ${Number(p.used_outputs)}/3</span>
        <button type="button" data-copy-diagnosis>复制诊断摘要</button>
      </div>
      <div class="decision-checks">${gates.map(g => `
        <div class="decision-check ${g.passed ? "passed" : "failed"}">
          <span>${g.name}</span><strong>${g.passed ? "通过" : "未通过"}</strong>
          <div><b>${g.actual}</b> · 最低 ${g.minimum}</div>
        </div>`).join("")}
      </div>
      ${details.length ? `<p>${escape(details.join(""))}</p>` : ""}
      ${accepted ? `<p>模型家族 · ${escape(p.family_prediction_name)} ${percent(p.family_probability)}</p>` : ""}
      <textarea class="diagnosis-text" readonly hidden aria-label="可手动复制的诊断摘要"></textarea>
    </section>
    <div class="diagnostics">${p.diagnostics.map((d, i) => `
      <span class="diagnostic ${d.accepted ? "accepted" : "rejected"}">挑战 ${i + 1} · ${Number(d.parsed_numbers)} 个数字 · ${d.accepted ? "计入" : "忽略"}</span>`).join("")}</div>
    ${api ? `<div class="result-note">API 有效回答 ${Number(api.received)}/${Number(api.requested)} · 尝试 ${Number(api.attempted)}/${Number(api.max_attempts)} · 未采用 ${api.errors.length} 次</div>` : ""}
    <div class="table-wrap"><table><thead><tr><th>排序</th><th>候选模型</th><th>家族</th><th>归因概率</th><th>分布相似度</th></tr></thead>
      <tbody>${candidates.map((item, i) => `
        <tr class="${!item.model ? "unknown-row" : accepted && item.model === p.accepted_model ? "winner" : ""}">
          <td>${i + 1}</td><td><strong>${escape(item.display_name)}</strong></td><td>${escape(item.family_name)}</td>
          <td><div class="probability-cell${item.model ? "" : " unknown-bar"}"><span><i style="width:${Math.min(item.probability * 100, 100)}%"></i></span><strong>${percent(item.probability)}</strong></div></td>
          <td>${item.model ? percent(item.profile_similarity) : "—"}</td>
        </tr>`).join("")}</tbody></table></div>
    <div class="result-guidance" role="note" aria-label="结果说明">
      <p>排名用于比较候选，只有通过全部条件才会给出具体型号。显示值经过四舍五入，判定使用原始数值。</p>
      <p>相近版本可能混淆，尤其是 GPT-6.2 Astra 与 GPT-6.3 Astra、GPT-6.1 Sol 与 GPT-6 Astra。</p>
      <p>Claude Code 的系统提示词会影响模型偏好，测试结果可能出现较大偏差。</p>
    </div>`;
}

export function renderResult(payload) {
  const view = describeDecision(payload);
  const result = document.getElementById("result");
  result.innerHTML = resultMarkup(payload, view);
  const button = result.querySelector("[data-copy-diagnosis]");
  const text = result.querySelector(".diagnosis-text");
  button.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(view.summary);
      button.textContent = "已复制摘要";
    } catch {
      text.value = view.summary;
      text.hidden = false;
      text.select();
      button.textContent = "请手动复制下方摘要";
    }
  });
  result.hidden = false;
  result.scrollIntoView({ behavior: "smooth", block: "start" });
}
