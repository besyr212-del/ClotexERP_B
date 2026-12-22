import {apiFetch} from './client';

export type PeriodKind='today'|'yesterday'|'week'|'month'|'year'|'custom';
export interface PeriodQuery{period:PeriodKind;from?:string;to?:string}
export interface SoldQty{meters:number;kg:number;invoices:number}
export interface Money{currency:string;total:number;count?:number}
export interface BranchMetrics{
  period:{kind:PeriodKind;from:string;to:string;prevFrom:string;prevTo:string;label:string};
  sales:{quantity:{current:SoldQty;previous:SoldQty};current:Money[];previous:Money[];topCustomers:Array<{name:string;currency:string;total:number}>;byItem:Array<{name:string;currency:string;total:number;meters:number}>;byColor:Array<{name:string;currency:string;total:number}>;byCreator:Array<{name:string;currency:string;total:number;count:number}>};
  purchases:{current:Money[];previous:Money[]};
  inactiveCustomers:{thresholdDays:number;count:number;items:Array<{id:string;name:string;lastPurchase:string}>};
  orders:{inPreparation:number;awaitingDelivery:number;open:number;late:number};
  samples:{open:number;overdueFollowUp:number;approvedNotConverted:number;overdueTasks:number};
  balances:{customers:Array<{currency:string;owedToUs:number;weOwe:number;pendingCheques:number;exposure:number}>;suppliers:Array<{currency:string;owedToUs:number;weOwe:number}>;customerAlerts:{promiseOverdue:number;limitExceeded:number};supplierPromiseOverdue:number};
  cash:Money[];
  cheques:{pending:number;overdue:number;pendingByCurrency:Money[]};
  inventory:{available:{rolls:number;meters:number;kg?:number};reserved:{rolls:number;meters:number;kg?:number};quarantined:{rolls:number;meters:number};withoutLocation:number;slowMoving:{thresholdDays:number;rolls:number;meters:number};pendingTransfers:number};
  external:{open:number;late:number;lateThresholdDays:number;partiallyReceived:number;metersSent:number;metersReceived:number;metersRemaining:number;settlementsInPeriod:Array<{category:string;meters:number}>};
  production:{open:number;late:number;byStatus:Array<{status:string;count:number}>};
  waiting:{salesDrafts:number;purchaseDrafts:number;pricingQueue:number;editRequests:number;wasteDrafts:number};
  users:{active:number;onlineNow:number};
  unavailable:Array<{key:string;label:string;reason:string}>;
}
export interface BranchOverview{id:string;code:string;name:string;isActive:boolean;metrics:BranchMetrics;lastActivityAt:string|null;users:{custom:number}}
export interface Overview{generatedAt:string;period:BranchMetrics['period'];branches:BranchOverview[];recentActivity:Array<{at:string;branch:string|null;username:string;action:string;entity_type:string|null}>}
export interface AlertType{type:string;label:string;dept:string;optional?:boolean}
export type Severity='HIGH'|'MEDIUM'|'LOW';
export type AlertStatus='OPEN'|'ACKNOWLEDGED'|'SNOOZED'|'RESOLVED';
export interface AlertRow{department:string;updatedByName:string|null;updatedAt:string|null;key:string;type:string;severity:Severity;title:string;detail:string;href:string;status:AlertStatus;assigneeUserId:string|null;assigneeName:string|null;snoozedUntil:string|null;note:string|null;firstSeenAt:string;lastSeenAt:string;resolvedAt:string|null}
export interface AlertSettings{inactiveCustomerDays:number;slowStockDays:number;externalLateDays:number;draftAgeDays:number;chequeDueSoonDays:number;disabledTypes:string[];enabledOptionalTypes:string[]}
export interface DecisionItem{kind:'EDIT_REQUEST'|'WASTE_DRAFT'|'PRICING'|'TRANSFER_DRAFT';id:string;title:string;detail:string;by:string|null;at:string|null;href:string;editRequestId?:string}
export interface LiquidityForecast{horizons:Array<{days:number;byCurrency:Array<{currency:string;confirmedCash:number;confirmedChequesDue:number;confirmedTotal:number;forecastCollections:number;forecastPayments:number;forecastTotal:number}>}>;undatedPayables:Array<{currency:string;total:number}>;notes:string[]}
export interface Oversight{users:Array<{id:string;branch:string;branchName:string;username:string;fullName:string|null;role:string;permMode:string;isActive:boolean;grants:number;open:{salesDrafts:number;purchaseDrafts:number;editRequests:number;followUpsOverdue:number;alertsAssigned:number};lastActivityAt:string|null}>;permissionLog:Array<{at:string;branch:string;target:string;changed_by:string;mode:string;granted_count:number;added:number;removed:number}>;exceptions:Array<{at:string;branch:string;kind:string;ref:string;amount:number|null;currency:string|null;user:string|null;detail:string|null}>}
export interface CostGroup{weightKg?:number;itemId:string;itemName:string;itemCode:string|null;colorId:string|null;colorName:string|null;rolls:number;meters:number;officialPricedRolls:number;adminRate:{scope:string;unitCostPerMeter:number;basis:'METER'|'KG';currency:string;since:string}|null}
export type ProfitDimension='item'|'color'|'roll'|'customer'|'invoice'|'creator';
export interface ProfitBreakdownRow{label:string;currency:string;revenue:number;cost:number;profit:number;marginPct:number|null;markupPct:number|null;lines:number}
export interface Profitability{period:{from:string;to:string};byCurrency:Array<{currency:string;revenue:number;cost:number;profit:number;marginPct:number|null;markupPct:number|null;pricedLines:number}>;unpriced:Array<{currency:string;lines:number;revenue:number;totalRevenue:number;sharePct:number|null}>;currencyMismatch:number;returns:{counted:Array<{currency:string;revenue:number;cost:number}>;excluded:number};belowCost:Array<{currency:string;lines:number;loss:number}>;by:ProfitDimension;breakdown:ProfitBreakdownRow[];notes:string[]}
export interface SeriesPoint{bucket:string;currency:string;total:number}
export interface Analytics{period:BranchMetrics['period'];bucketUnit:'day'|'month';sales:SeriesPoint[];purchases:SeriesPoint[];receipts:SeriesPoint[];payments:SeriesPoint[];cashMovement:{current:Array<{currency:string;receipts:number;payments:number}>;previous:Array<{currency:string;receipts:number;payments:number}>};customerAging:Array<{currency:string;d0_30:number;d31_60:number;d61_90:number;d90plus:number;unallocated:number}>;agingNote:string;inventoryByStatus:Array<{status:string;rolls:number;meters:number;kg:number}>;inventoryByWarehouse:Array<{warehouse:string;rolls:number;meters:number}>}
export interface DashPrefs{hidden:string[];order:string[];defaultTab?:string;defaultPeriod?:Exclude<PeriodKind,'custom'>}
export interface CostRoll{rollId:string;barcode:string;meters:number;kg:number|null;officialPriced:boolean;rate:{scope:string;cost:number;basis:'METER'|'KG';currency:string}|null}
export interface RateHistoryRow{scope:string;cost:number;basis:string;currency:string;since:string;by:string|null;note:string|null;color:string|null;barcode:string|null}

const qs=(p:PeriodQuery,extra:Record<string,string|undefined>={})=>{
  const q=new URLSearchParams({period:p.period});
  if(p.period==='custom'){if(p.from)q.set('from',p.from);if(p.to)q.set('to',p.to);}
  for(const [k,v] of Object.entries(extra))if(v)q.set(k,v);
  return `?${q}`;
};
export type Scope='owner'|'branch';
const base=(s:Scope)=>s==='owner'?'/api/platform':'/api/management';
export const fetchOverview=async(s:Scope,p:PeriodQuery,cls:{season?:string;patternId?:string}={})=>(await apiFetch<{ok:boolean;data:Overview}>(`${base(s)}/overview${qs(p,cls)}`)).data;
export const fetchAlerts=async(status?:string)=>(await apiFetch<{ok:boolean;data:{types:AlertType[];alerts:AlertRow[]}}>(`/api/management/alerts${status?`?status=${status}`:''}`)).data;
export const alertAction=(body:{key:string;action:'ack'|'snooze'|'assign'|'reopen'|'note';until?:string;assigneeUserId?:string|null;note?:string})=>apiFetch<{ok:boolean}>('/api/management/alerts/action',{method:'POST',body:JSON.stringify(body)});
export const fetchAlertSettings=async()=>(await apiFetch<{ok:boolean;data:{settings:AlertSettings;types:AlertType[]}}>('/api/management/alert-settings')).data;
export const saveAlertSettings=async(b:Partial<AlertSettings>)=>(await apiFetch<{ok:boolean;data:AlertSettings}>('/api/management/alert-settings',{method:'PUT',body:JSON.stringify(b)})).data;
export const fetchDecisions=async()=>(await apiFetch<{ok:boolean;data:DecisionItem[]}>('/api/management/decisions')).data;
export const fetchLiquidity=async()=>(await apiFetch<{ok:boolean;data:LiquidityForecast}>('/api/management/liquidity')).data;
export const fetchSummary=async(kind:'daily'|'weekly'|'monthly')=>(await apiFetch<{ok:boolean;data:{text:string;alerts:{opened:number;resolved:number;active:number;high:number};pendingDecisions:number}}>(`/api/management/summary?kind=${kind}`)).data;
export const fetchOversight=async(s:Scope)=>(await apiFetch<{ok:boolean;data:Oversight}>(s==='owner'?'/api/platform/users':'/api/management/oversight')).data;
export const fetchOwnerAlerts=async()=>(await apiFetch<{ok:boolean;data:Array<{branchId:string;branch:string;alerts:AlertRow[];decisions:DecisionItem[];liquidity:LiquidityForecast}>}>('/api/platform/alerts')).data;
export const fetchCostGroups=async(branchId:string,o:{onlyMissing?:boolean;search?:string}={})=>(await apiFetch<{ok:boolean;data:CostGroup[]}>(`/api/platform/admin-cost/groups?branchId=${branchId}${o.onlyMissing?'&onlyMissing=true':''}${o.search?`&search=${encodeURIComponent(o.search)}`:''}`)).data;
export const saveCostRates=(branchId:string,rates:Array<{scope:'ITEM'|'ITEM_COLOR'|'ROLL';itemId?:string|null;colorId?:string|null;rollId?:string|null;unitCostPerMeter:number;basis?:'METER'|'KG';currency:string}>)=>apiFetch<{ok:boolean}>(`/api/platform/admin-cost/rates?branchId=${branchId}`,{method:'PUT',body:JSON.stringify({rates})});
export const fetchProfitability=async(branchId:string,p:PeriodQuery,by:ProfitDimension='item')=>(await apiFetch<{ok:boolean;data:Profitability}>(`/api/platform/admin-cost/profitability${qs(p,{branchId,by})}`)).data;
export const fetchDelegates=async(branchId:string)=>(await apiFetch<{ok:boolean;data:Array<{user_id:string;name:string}>}>(`/api/platform/admin-cost/delegates?branchId=${branchId}`)).data;
export const saveDelegates=(branchId:string,userIds:string[])=>apiFetch<{ok:boolean}>(`/api/platform/admin-cost/delegates?branchId=${branchId}`,{method:'PUT',body:JSON.stringify({userIds})});

// ── تحليلات الرسوم، التخصيص، وإجراءات المالك على أي فرع ──
export type HistoryScope='historical'|'new'|'all';
export interface HistoryRow{currency:string;kind:'sales'|'salesReturns'|'receipts'|'payments'|'purchases'|'purchaseReturns'|'otherJournals';source:'historical'|'new';count:number;total:number}
export const fetchStatementHistory=async(s:Scope,from:string,to:string,scope:HistoryScope,branchId?:string)=>(await apiFetch<{ok:boolean;data:{rows:HistoryRow[]}}>(`${base(s)}/statement-history${qs({period:'custom',from,to},{scope,branchId:s==='owner'?branchId:undefined})}`)).data.rows;
export const fetchAnalytics=async(s:Scope,p:PeriodQuery,branchId?:string)=>(await apiFetch<{ok:boolean;data:Analytics}>(`${base(s)}/analytics${qs(p,{branchId:s==='owner'?branchId:undefined})}`)).data;
const pbase=(s:Scope)=>`${base(s)}/preferences`;
export const fetchPrefs=async(s:Scope)=>(await apiFetch<{ok:boolean;data:DashPrefs|null}>(pbase(s))).data;
export const savePrefs=async(s:Scope,p:DashPrefs)=>(await apiFetch<{ok:boolean;data:DashPrefs}>(pbase(s),{method:'PUT',body:JSON.stringify(p)})).data;
export const resetPrefs=(s:Scope)=>apiFetch<{ok:boolean}>(pbase(s),{method:'DELETE'});
export const ownerAlertAction=(branchId:string,body:Parameters<typeof alertAction>[0])=>apiFetch<{ok:boolean}>(`/api/platform/alerts/action?branchId=${branchId}`,{method:'POST',body:JSON.stringify(body)});
export const ownerAlertSettings=async(branchId:string)=>(await apiFetch<{ok:boolean;data:{settings:AlertSettings;types:AlertType[]}}>(`/api/platform/alert-settings?branchId=${branchId}`)).data;
export const ownerSaveAlertSettings=async(branchId:string,b:Partial<AlertSettings>)=>(await apiFetch<{ok:boolean;data:AlertSettings}>(`/api/platform/alert-settings?branchId=${branchId}`,{method:'PUT',body:JSON.stringify(b)})).data;
export const fetchBranchUsers=async(branchId:string)=>(await apiFetch<{ok:boolean;data:Array<{id:string;name:string}>}>(`/api/platform/branch-users?branchId=${branchId}`)).data;
export const fetchOwnerSummary=async(branchId:string,kind:'daily'|'weekly'|'monthly')=>(await apiFetch<{ok:boolean;data:{text:string}}>(`/api/platform/summary?branchId=${branchId}&kind=${kind}`)).data;
export const fetchCostRolls=async(branchId:string,itemId:string,colorId:string|null,onlyMissing:boolean)=>(await apiFetch<{ok:boolean;data:CostRoll[]}>(`/api/platform/admin-cost/rolls?branchId=${branchId}&itemId=${itemId}${colorId?`&colorId=${colorId}`:''}${onlyMissing?'&onlyMissing=true':''}`)).data;
export const fetchRateHistory=async(branchId:string,itemId:string)=>(await apiFetch<{ok:boolean;data:RateHistoryRow[]}>(`/api/platform/admin-cost/history?branchId=${branchId}&itemId=${itemId}`)).data;

// ── التسعير الإداري الجماعي وقيمة المخزون (للمالك فقط؛ الخادم يفرض) ──
export interface DefaultRate{level:'COLOR'|'ITEM';cost:number;basis:'METER'|'KG';currency:string;since:string;upcoming:boolean}
export interface StockCostRow{key:string;itemId:string;itemName:string;itemCode:string|null;colorId:string|null;colorName:string|null;colorCode:string|null;cartela:string|null;unit:'LENGTH'|'WEIGHT'|'MIXED';rolls:number;meters:number;kg:number;pricedRolls:number;unpricedRolls:number;rate:{scope:string;cost:number;basis:'METER'|'KG';currency:string}|null;mixedRate:boolean;defaultRate:DefaultRate|null;costValue:Array<{currency:string;value:number}>;sellPriceUsd:number|null;sellValueUsd:number|null;comparable:{rolls:number;costUsd:number;sellUsd:number;profit:number;marginPct:number|null;markupPct:number|null}|null}
export interface StockCostTable{rows:StockCostRow[];warehouses:Array<{id:string;name:string}>;truncated:boolean}
export interface ValAgg{rolls:number;meters:number;kg:number;pricedRolls:number;unpricedRolls:number;costCoveragePct:number|null;costByCurrency:Array<{currency:string;value:number;rolls:number}>;sellRolls:number;noSellPriceRolls:number;sellValueUsd:number;comparable:{rolls:number;costUsd:number;sellUsd:number;profit:number;marginPct:number|null;markupPct:number|null;sharePct:number|null;byCostCurrency:Array<{currency:string;rolls:number;cost:number;costUsd:number}>};excluded:{rolls:number;meters:number;kg:number;noCost:number;noSellPrice:number;noFx:number};notConvertibleRolls:number}
export interface ValBreakdownRow extends ValAgg{label:string;key:string}
export interface StockValuation extends ValAgg{totalRolls:number;breakdown:{warehouse:ValBreakdownRow[];item:ValBreakdownRow[];color:ValBreakdownRow[];status:ValBreakdownRow[];stage:ValBreakdownRow[];stagnant:ValBreakdownRow[]};atDyers:ValAgg;stagnantDays:number;fx:{used:Record<string,number>;source:'query'|'stored'|'none';details:Array<{currency:string;unitsPerUsd:number;setAt:string;by:string|null}>};notes:string[]}
export interface BranchValuation{branchId:string;branch:string;code:string;rolls:number;pricedRolls:number;costCoveragePct:number|null;costByCurrency:Array<{currency:string;value:number;rolls:number}>;sellValueUsd:number;comparable:ValAgg['comparable'];excluded:ValAgg['excluded']}
export interface StockQuery{warehouseId?:string;search?:string;unit?:''|'LENGTH'|'WEIGHT';stage?:''|'RAW'|'FINISHED';status?:'all'|'unpriced'|'priced'|'partial';fx?:string;stagnantDays?:number}
export interface BulkSelection{groups?:Array<{itemId:string;colorId:string|null}>;rollIds?:string[];warehouseId?:string|null;unit?:'LENGTH'|'WEIGHT'|null;stage?:'RAW'|'FINISHED'|null;allUnpriced?:boolean}
export interface BulkCostBody{selection:BulkSelection;cost:number;basis:'METER'|'KG';currency:string;mode:'MISSING_ONLY'|'ALL';setAsDefault?:{level:'COLOR'|'ITEM';effectiveFrom?:string|null}|null;note?:string|null}
export interface BulkCostPreview{selectedRolls:number;affectedRolls:number;alreadyPricedAffected:number;leftUntouched:number;skippedNoQuantity:number;items:number;meters:number;kg:number;newValue:number;currency:string;basis:'METER'|'KG';mode:string;groups:Array<{item:string;color:string|null;rolls:number}>}
export interface CostBatch{id:string;kind:'COST'|'SELLING_PRICE'|'DEFAULT'|'IMPORT';mode:string|null;basis:string|null;currency:string|null;unitValue:number|null;rolls:number;items:number;meters:number|null;kg:number|null;total:number|null;summary:{items?:Array<{name:string;previous:number|null;price:number}>;groups?:Array<{item:string;color:string|null;rolls:number}>;note?:string|null;level?:string;effectiveFrom?:string|null}|null;at:string;by:string|null;replaced:number}
export interface ImportRow{line:number;itemCode?:string|null;colorCode?:string|null;barcode?:string|null;cost?:number|null;currency?:string|null;unit?:string|null;sellPrice?:number|null}
export interface ImportOptions{target:'EXISTING'|'DEFAULT'|'BOTH';mode:'MISSING_ONLY'|'ALL';defaultFrom?:string|null}
export interface ImportRowResult{line:number;status:'OK'|'REJECTED'|'DUPLICATE';reason:string|null;kind:'ROLL'|'GROUP'|'PRICE_ONLY'|null;label:string;affectedRolls:number;newValue:number;currency:string|null;basis:'METER'|'KG'|null;sellPrice:number|null}
export interface ImportPreview{rows:ImportRowResult[];summary:{total:number;ok:number;rejected:number;duplicate:number;affectedRolls:number;meters:number;kg:number;valueByCurrency:Array<{currency:string;value:number}>;priceUpdates:number;defaultsToSet:number}}
const stockQs=(branchId:string,q:StockQuery)=>`branchId=${branchId}${q.warehouseId?`&warehouseId=${q.warehouseId}`:''}${q.search?`&search=${encodeURIComponent(q.search)}`:''}${q.unit?`&unit=${q.unit}`:''}${q.stage?`&stage=${q.stage}`:''}${q.status?`&status=${q.status}`:''}${q.fx?`&fx=${encodeURIComponent(q.fx)}`:''}${q.stagnantDays?`&stagnantDays=${q.stagnantDays}`:''}`;
const send=(body:unknown,method:'POST'|'PUT'='POST')=>({method,body:JSON.stringify(body)});
export const fetchStockCost=async(branchId:string,q:StockQuery)=>(await apiFetch<{ok:boolean;data:StockCostTable}>(`/api/platform/admin-cost/stock?${stockQs(branchId,q)}`)).data;
export const fetchStockValuation=async(branchId:string,q:StockQuery)=>(await apiFetch<{ok:boolean;data:StockValuation}>(`/api/platform/admin-cost/valuation?${stockQs(branchId,q)}`)).data;
export const previewBulkCost=async(branchId:string,body:BulkCostBody)=>(await apiFetch<{ok:boolean;data:BulkCostPreview}>(`/api/platform/admin-cost/bulk-preview?branchId=${branchId}`,send(body))).data;
export const applyBulkCost=async(branchId:string,body:BulkCostBody)=>(await apiFetch<{ok:boolean;data:{batchId:string;applied:number;defaultsSet:number;preview:BulkCostPreview}}>(`/api/platform/admin-cost/bulk-apply?branchId=${branchId}`,send(body))).data;
export const saveDefaultCosts=async(branchId:string,body:{groups:Array<{itemId:string;colorId:string|null}>;cost:number;basis:'METER'|'KG';currency:string;level:'COLOR'|'ITEM';effectiveFrom?:string|null;note?:string|null})=>(await apiFetch<{ok:boolean;data:{batchId:string;saved:number}}>(`/api/platform/admin-cost/defaults?branchId=${branchId}`,send(body,'PUT'))).data;
export const saveSellingPrices=async(branchId:string,items:Array<{itemId:string;price:number}>,note?:string)=>(await apiFetch<{ok:boolean;data:{batchId:string;updated:number}}>(`/api/platform/admin-cost/selling-prices?branchId=${branchId}`,send({items,note:note||null},'PUT'))).data;
export const fetchCostBatches=async(branchId:string)=>(await apiFetch<{ok:boolean;data:CostBatch[]}>(`/api/platform/admin-cost/batches?branchId=${branchId}`)).data;
export const previewCostImport=async(branchId:string,rows:ImportRow[],o:ImportOptions)=>(await apiFetch<{ok:boolean;data:ImportPreview}>(`/api/platform/admin-cost/import-preview?branchId=${branchId}`,send({rows,...o}))).data;
export const applyCostImport=async(branchId:string,rows:ImportRow[],o:ImportOptions)=>(await apiFetch<{ok:boolean;data:{batchId:string;appliedRolls:number;defaultsSet:number;pricesUpdated:number;summary:ImportPreview['summary']}}>(`/api/platform/admin-cost/import-apply?branchId=${branchId}`,send({rows,...o}))).data;
export const fetchAnalysisFx=async(branchId:string)=>(await apiFetch<{ok:boolean;data:{rates:Record<string,number>;details:Array<{currency:string;unitsPerUsd:number;setAt:string;by:string|null}>}}>(`/api/platform/admin-cost/analysis-fx?branchId=${branchId}`)).data;
export const saveAnalysisFx=async(branchId:string,rates:Record<string,number>)=>(await apiFetch<{ok:boolean;data:{saved:number}}>(`/api/platform/admin-cost/analysis-fx?branchId=${branchId}`,send({rates},'PUT'))).data;
export const fetchBranchesValuation=async()=>(await apiFetch<{ok:boolean;data:BranchValuation[]}>('/api/platform/admin-cost/valuation-branches')).data;
