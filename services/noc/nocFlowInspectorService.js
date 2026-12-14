"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.listOrganizationFlows = listOrganizationFlows;
exports.getFlowBlueprint = getFlowBlueprint;
const app_error_js_1 = require("./nocErrors");
const genesys_client_js_1 = require("./nocGenesysClient");
async function listOrganizationFlows(organizationId) {
    const organization = await (0, organization_service_js_1.getOrganizationById)(organizationId);
    if (!organization) {
        throw new app_error_js_1.NocError(`No existe la organización '${organizationId}'.`, 404, "ORGANIZATION_NOT_FOUND");
    }
    try {
        const flows = [];
        for (let pageNumber = 1; pageNumber <= 4; pageNumber++) {
            const res = await (0, genesys_client_js_1.genesysRequest)(organizationId, `/api/v2/flows?pageSize=100&pageNumber=${pageNumber}`);
            for (const f of res.entities ?? []) {
                if (!f.id || !f.name)
                    continue;
                flows.push({
                    id: f.id,
                    name: f.name,
                    type: f.type ?? "UNKNOWN",
                    description: f.description?.trim() || null,
                    divisionName: f.division?.name ?? null,
                    publishedVersion: f.publishedVersion?.id ?? null
                });
            }
            if (!res.pageCount || pageNumber >= res.pageCount)
                break;
        }
        flows.sort((a, b) => a.name.localeCompare(b.name));
        return { available: true, forbidden: false, error: null, flows };
    }
    catch (error) {
        if (error instanceof app_error_js_1.NocError && (error.statusCode === 401 || error.statusCode === 429)) {
            throw error;
        }
        const forbidden = error instanceof app_error_js_1.NocError && error.statusCode === 403;
        return {
            available: false,
            forbidden,
            error: forbidden
                ? "El cliente OAuth no tiene permiso 'architect:flow:view' para consultar flujos."
                : error instanceof app_error_js_1.NocError
                    ? error.message
                    : "No se pudieron listar los flujos de Architect.",
            flows: []
        };
    }
}
function extractText(val) {
    if (typeof val === "string" && val.trim())
        return val.trim();
    if (val && typeof val === "object") {
        const rec = val;
        if (typeof rec.text === "string" && rec.text.trim())
            return rec.text.trim();
        if (typeof rec.exp === "string" && rec.exp.trim())
            return rec.exp.trim();
        if (typeof rec.name === "string" && rec.name.trim())
            return rec.name.trim();
        if (typeof rec.value === "string" && rec.value.trim())
            return rec.value.trim();
    }
    return null;
}
function extractIntents(cfg) {
    const nluMeta = (cfg.nluMetaData ?? {});
    let rawNluIntents = [];
    if (typeof nluMeta.rawNlu === "string" && nluMeta.rawNlu.trim()) {
        try {
            const parsed = JSON.parse(nluMeta.rawNlu);
            if (Array.isArray(parsed.intents)) {
                rawNluIntents = parsed.intents;
            }
        }
        catch {
            // ignore malformed rawNlu
        }
    }
    else if (nluMeta.rawNlu && typeof nluMeta.rawNlu === "object") {
        const obj = nluMeta.rawNlu;
        if (Array.isArray(obj.intents)) {
            rawNluIntents = obj.intents;
        }
    }
    const nlu = (cfg.naturalLanguageUnderstanding ?? cfg.nlu ?? {});
    const rawIntents = (rawNluIntents.length > 0
        ? rawNluIntents
        : Array.isArray(cfg.intents)
            ? cfg.intents
            : Array.isArray(nlu.intents)
                ? nlu.intents
                : nluMeta.intents && typeof nluMeta.intents === "object" && !Array.isArray(nluMeta.intents)
                    ? Object.entries(nluMeta.intents).map(([k, v]) => ({
                        name: k,
                        ...(v && typeof v === "object" ? v : {})
                    }))
                    : []);
    return rawIntents
        .map((intent, idx) => {
        const name = String(intent.name ?? `Intent ${idx + 1}`).trim();
        const id = String(intent.id ?? name ?? idx);
        const rawUtterances = Array.isArray(intent.utterances) ? intent.utterances : [];
        const utterances = [];
        for (const u of rawUtterances) {
            if (typeof u === "string" && u.trim()) {
                utterances.push(u.trim());
            }
            else if (u && typeof u === "object") {
                const uRec = u;
                if (typeof uRec.text === "string" && uRec.text.trim()) {
                    utterances.push(uRec.text.trim());
                }
                else if (Array.isArray(uRec.segments)) {
                    const joined = uRec.segments
                        .map((seg) => (seg && typeof seg === "object" ? String(seg.text ?? "") : ""))
                        .join("")
                        .trim();
                    if (joined)
                        utterances.push(joined);
                }
            }
        }
        const rawSlots = Array.isArray(intent.slotTypes)
            ? intent.slotTypes
            : Array.isArray(intent.slots)
                ? intent.slots
                : [];
        const slots = rawSlots
            .map((s) => (s && typeof s === "object" ? String(s.name ?? "") : String(s ?? "")))
            .filter(Boolean);
        return {
            id,
            name,
            utterances: [...new Set(utterances)],
            utteranceCount: utterances.length,
            slots
        };
    })
        .sort((a, b) => b.utteranceCount - a.utteranceCount || a.name.localeCompare(b.name));
}
async function getFlowBlueprint(organizationId, flowId) {
    const organization = await (0, organization_service_js_1.getOrganizationById)(organizationId);
    if (!organization) {
        throw new app_error_js_1.NocError(`No existe la organización '${organizationId}'.`, 404, "ORGANIZATION_NOT_FOUND");
    }
    try {
        const cfg = await (0, genesys_client_js_1.genesysRequest)(organizationId, `/api/v2/flows/${encodeURIComponent(flowId)}/latestconfiguration`);
        const intents = extractIntents(cfg);
        const totalUtterances = intents.reduce((sum, i) => sum + i.utteranceCount, 0);
        const rawVars = Array.isArray(cfg.variables) ? cfg.variables : [];
        const variables = rawVars
            .map((v) => ({
            name: String(v.name ?? ""),
            type: String(v.type ?? "unknown")
        }))
            .filter((v) => v.name)
            .slice(0, 60);
        const rawSequences = Array.isArray(cfg.flowSequenceItemList)
            ? cfg.flowSequenceItemList
            : [];
        const dataActions = [];
        const businessRules = [];
        const exitRoutes = [];
        const sequences = [];
        const seqNameById = new Map();
        const derivedBySeqId = new Map();
        for (const seq of rawSequences) {
            const seqId = String(seq.id ?? "");
            const seqName = String(seq.name ?? seqId ?? "Secuencia");
            if (seqId)
                seqNameById.set(seqId, seqName);
        }
        for (const seq of rawSequences) {
            const seqId = String(seq.id ?? "");
            const seqName = String(seq.name ?? seqId ?? "Secuencia");
            const seqType = String(seq.__type ?? seq.type ?? "Task");
            const actionList = Array.isArray(seq.actionList)
                ? seq.actionList
                : [];
            const steps = [];
            for (const act of actionList) {
                const actType = String(act.__type ?? act.type ?? "Action");
                const actName = String(act.name ?? actType);
                const trackingId = typeof act.trackingId === "number" ? act.trackingId : null;
                let detail = null;
                if (/dataaction/i.test(actType)) {
                    const daObj = (act.dataAction ?? {});
                    const cat = extractText(act.category) ?? extractText(daObj.category);
                    const daName = extractText(daObj.name) ?? extractText(act.dataActionName) ?? actName;
                    const daId = extractText(daObj.id) ?? extractText(act.dataActionId);
                    const outputs = Object.keys(act).filter((k) => /output|success|failure|timeout/i.test(k));
                    dataActions.push({
                        sequenceName: seqName,
                        actionName: actName,
                        category: cat,
                        dataActionName: daName,
                        dataActionId: daId,
                        outputs
                    });
                    detail = [cat, daName].filter(Boolean).join(" · ") || null;
                }
                else if (/decision|switch|wait/i.test(actType)) {
                    const condition = extractText(act.condition) ?? extractText(act.expression);
                    const branches = [];
                    if (act.yesAction || act.yes)
                        branches.push("Sí");
                    if (act.noAction || act.no)
                        branches.push("No");
                    if (Array.isArray(act.cases)) {
                        for (const c of act.cases) {
                            const lbl = extractText(c.value) ?? extractText(c.name);
                            if (lbl)
                                branches.push(lbl);
                        }
                    }
                    businessRules.push({
                        sequenceName: seqName,
                        actionName: actName,
                        actionType: actType,
                        condition,
                        branches
                    });
                    detail = condition ? `Condición: ${condition}` : null;
                }
                else if (/calltask|transfertask|jumptoreusabletask/i.test(actType)) {
                    const targetId = typeof act.taskReference === "string"
                        ? act.taskReference
                        : typeof act.targetTaskId === "string"
                            ? act.targetTaskId
                            : "";
                    const targetName = (typeof act.taskName === "string" && act.taskName.trim()) ||
                        (typeof act.targetTaskName === "string" && act.targetTaskName.trim()) ||
                        (targetId ? seqNameById.get(targetId) : undefined) ||
                        targetId ||
                        actName;
                    const label = targetName;
                    const set = derivedBySeqId.get(seqId) ?? new Set();
                    set.add(label);
                    derivedBySeqId.set(seqId, set);
                    detail = `Deriva a: ${label}`;
                }
                else if (/transfer|disconnect|exit|jump/i.test(actType)) {
                    const target = extractText(act.targetQueue) ??
                        extractText(act.targetFlow) ??
                        extractText(act.targetUser) ??
                        extractText(act.number) ??
                        extractText(act.target) ??
                        actType;
                    exitRoutes.push({
                        sequenceName: seqName,
                        actionType: actType,
                        actionName: actName,
                        target
                    });
                    detail = `Destino: ${target}`;
                }
                steps.push({ trackingId, type: actType, name: actName, detail });
            }
            sequences.push({
                id: seqId,
                name: seqName,
                type: seqType,
                stepCount: steps.length,
                steps: steps.slice(0, 80)
            });
        }
        const mappingsObj = (cfg.nluMetaData?.mappings ?? {});
        const intentsToTasks = (mappingsObj.intentsToReusableTasks ?? {});
        const intentTaskMap = Object.entries(intentsToTasks)
            .map(([intentName, refObj]) => {
            const taskId = typeof refObj?.id === "string" ? refObj.id : "";
            const taskName = (taskId && seqNameById.get(taskId)) || taskId || "Sin tarea";
            const derivedTasks = [...(derivedBySeqId.get(taskId) ?? [])];
            return { intentName, taskId, taskName, derivedTasks };
        })
            .sort((a, b) => a.intentName.localeCompare(b.intentName));
        return {
            available: true,
            forbidden: false,
            error: null,
            flowId,
            name: String(cfg.name ?? flowId),
            type: String(cfg.type ?? "UNKNOWN"),
            defaultLanguage: typeof cfg.defaultLanguage === "string" ? cfg.defaultLanguage : null,
            supportedLanguages: Array.isArray(cfg.supportedLanguages)
                ? cfg.supportedLanguages.map((l) => String(l))
                : [],
            generatedAt: new Date().toISOString(),
            intents,
            totalUtterances,
            dataActions,
            businessRules,
            exitRoutes,
            intentTaskMap,
            variables,
            sequences
        };
    }
    catch (error) {
        if (error instanceof app_error_js_1.NocError && (error.statusCode === 401 || error.statusCode === 429)) {
            throw error;
        }
        const forbidden = error instanceof app_error_js_1.NocError && error.statusCode === 403;
        return {
            available: false,
            forbidden,
            error: forbidden
                ? "El cliente OAuth no tiene permiso 'architect:flow:view' para leer la configuración del flujo."
                : error instanceof app_error_js_1.NocError
                    ? error.message
                    : "No se pudo leer la configuración interna del flujo.",
            flowId,
            name: flowId,
            type: "UNKNOWN",
            defaultLanguage: null,
            supportedLanguages: [],
            generatedAt: new Date().toISOString(),
            intents: [],
            totalUtterances: 0,
            dataActions: [],
            businessRules: [],
            exitRoutes: [],
            intentTaskMap: [],
            variables: [],
            sequences: []
        };
    }
}
