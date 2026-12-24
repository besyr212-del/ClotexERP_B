import {apiFetch} from './client';

export type BalanceKind='customers'|'suppliers';
export interface Aging{d0_30:number;d31_60:number;d61_90:number;d90plus:number;unallocated:number}
export interface CurrencyBalance{
  currency:string;balance:number;side:'OWES_US'|'WE_OWE'|'ZERO';pendingCheques:number;overdueCheques:number;returnedCheques:number;inHandCheques:number;depositedCheques:number;endorsedCheques:number;dueTodayCheques:number;exposure:number;lastPaymentAmount:number;totalDebit:number;totalCredit:number;expectedBalance:number;aging:Aging;
  openInvoices:number;sales12m:number;lastOperationDate:string|null;lastPaymentDate:string|null;creditLimit:number|null;limitExceeded:boolean;
}
export interface PartyBalanceRow{
  id:string;code:string|null;name:string;phone:string|null;isActive:boolean;telegramEnabled:boolean;telegramChatId:string|null;
  currencies:CurrencyBalance[];
  profile:{ownerUserId:string|null;ownerName:string|null;expectedCollectionDate:string|null;promisedAmount:number|null;promisedCurrency:string|null;creditLimit:number|null;creditLimitCurrency:string|null}|null;
  alerts:{promiseOverdue:boolean;limitExceeded:boolean};lastOperationDate:string|null;lastPaymentDate:string|null;lastNote:string|null;
}
export interface PartyBalancesResult{
  agingBasis:'INVOICE_DATE';dueDatesAvailable:false;note:string;rows:PartyBalanceRow[];
  totals:Array<{currency:string;owedToUs:number;weOwe:number;pendingCheques:number;exposure:number;parties:number}>;
  summary:PartyBalancesSummary[];
}
export interface PartyBalancesSummary{currency:string;parties:number;debtors:number;creditors:number;net:number;pendingCheques:number;endorsedCheques:number;overdueCheques:number;returnedCheques:number;potentialNet:number;exposure:number}
export type SideFilter='debtors'|'creditors';
export type ChequeFilter='any'|'inHand'|'deposited'|'endorsed'|'dueToday'|'overdue'|'returned';
export interface PartyChequeRow{checkId:string;checkNo:string;bankName:string;amount:number;currency:string;dueDate:string;status:string;bucket:'IN_HAND'|'DEPOSITED'|'ENDORSED'|'RETURNED';overdue:boolean;dueToday:boolean;receiptVoucherId:string|null;receiptVoucherNo:string|null;paymentVoucherId:string|null;paymentVoucherNo:string|null;endorsedTo:string|null}
export interface BalanceQuery{search?:string;currency?:string;side?:SideFilter;cheque?:ChequeFilter;onlyWithBalance?:boolean;onlyAlerts?:boolean;sort?:'name'|'balance'|'lastPayment'|'lastOperation';dir?:'asc'|'desc';salesRepId?:string}
export interface ProfileInput{
  ownerUserId?:string|null;creditLimit?:number|null;creditLimitCurrency?:string|null;
  expectedCollectionDate?:string|null;promisedAmount?:number|null;promisedCurrency?:string|null;
}
export interface PartyNote{id:string;note:string;created_at:string;author:string|null}

export async function getPartyBalances(kind:BalanceKind,q:BalanceQuery={}){
  const p=new URLSearchParams();
  if(q.search)p.set('search',q.search);if(q.currency)p.set('currency',q.currency);
  if(q.side)p.set('side',q.side);if(q.cheque)p.set('cheque',q.cheque);
  if(q.onlyWithBalance)p.set('onlyWithBalance','true');if(q.onlyAlerts)p.set('onlyAlerts','true');
  if(q.sort)p.set('sort',q.sort);if(q.dir)p.set('dir',q.dir);
  if(q.salesRepId)p.set('salesRepId',q.salesRepId);
  return (await apiFetch<{ok:boolean;data:PartyBalancesResult}>(`/api/party-balances/${kind}${p.toString()?`?${p}`:''}`)).data;
}
export async function savePartyProfile(kind:BalanceKind,id:string,input:ProfileInput){
  return apiFetch<{ok:boolean}>(`/api/party-balances/${kind}/${id}/profile`,{method:'PUT',body:JSON.stringify(input)});
}
export async function listPartyNotes(kind:BalanceKind,id:string){
  return (await apiFetch<{ok:boolean;data:PartyNote[]}>(`/api/party-balances/${kind}/${id}/notes`)).data;
}
export async function addPartyNote(kind:BalanceKind,id:string,note:string){
  return apiFetch<{ok:boolean}>(`/api/party-balances/${kind}/${id}/notes`,{method:'POST',body:JSON.stringify({note})});
}
export interface BranchChequeRow extends PartyChequeRow{customerId:string;customerName:string;customerCode:string|null}
export interface BranchChequesResult{rows:BranchChequeRow[];totalsByCurrency:Array<{currency:string;amount:number;count:number}>}
export async function listPartyCheques(id:string){
  return (await apiFetch<{ok:boolean;data:PartyChequeRow[]}>(`/api/party-balances/customers/${id}/cheques`)).data;
}
export async function listFilteredCustomerCheques(q:BalanceQuery&{bucket:ChequeFilter}){
  const p=new URLSearchParams();
  p.set('bucket',q.bucket);
  if(q.search)p.set('search',q.search);if(q.currency)p.set('currency',q.currency);
  if(q.side)p.set('side',q.side);
  if(q.onlyWithBalance)p.set('onlyWithBalance','true');if(q.onlyAlerts)p.set('onlyAlerts','true');
  if(q.salesRepId)p.set('salesRepId',q.salesRepId);
  return (await apiFetch<{ok:boolean;data:BranchChequesResult}>(`/api/party-balances/customers/cheques?${p}`)).data;
}

