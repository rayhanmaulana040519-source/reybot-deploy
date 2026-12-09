//+------------------------------------------------------------------+
//|                                              XAU_PipScalper_v2.mq5|
//|          REYBOT - pip scalper with martingale level 2, ready to use |
//+------------------------------------------------------------------+
#property copyright "REYBOT - XAU pip scalper v2.00"
#property version   "2.00"
#property strict

#include <Trade\Trade.mqh>

//--- inputs
input group "=== Money ==="
input double   InpBaseLot            = 0.01;   // Base lot
input bool     InpUseMoneyManagement  = true;   // Size the lot from the balance
input double   InpRiskPercent        = 2.0;    // Max risk per trade (% of balance)
input double   InpMaxLotPerTrade      = 0.10;   // Hard lot cap per order (gentle)

input group "=== Pips (1 pip = 10 points on XAUUSD) ==="
input double   InpTakeProfitPips      = 12.0;   // Take profit (pips)
input double   InpStopLossPips        = 6.0;    // Stop loss (pips)

input group "=== Martingale ==="
input bool     InpUseMartingale      = true;   // Martingale on
input double   InpMartingaleMult      = 2.0;    // Multiplier (0.01 -> 0.02)
input int      InpMartingaleMaxLevel  = 2;      // Stop at this level, no further
input int      InpMaxPositions        = 3;      // Max open positions at once

input group "=== Trailing ==="
input bool     InpUseTrailing        = true;   // Trailing stop on
input double   InpTrailStartPips      = 8.0;    // Start trailing after (pips)
input double   InpTrailPips           = 4.0;    // Trail distance (pips)

// the tight trail the operator asked for: it arms far earlier than the pips
// trail above and keeps the stop right behind the price, so a small move is
// banked instead of given back. Both may stay on: this one always sits closer,
// and the wider trail only ever moves a stop further out, never looser.
input group "=== Tight trail ==="
input bool     EnableTightTrail       = true;   // Trail tight behind the price
input int      TrailStartPoints       = 15;     // Start trailing after (points)
input int      TrailDistancePts       = 15;     // SL distance behind the price (points)
input int      TrailStepPoints        = 1;      // Move again every (points)

input group "=== Entry ==="
input ENUM_TIMEFRAMES InpTimeframe   = PERIOD_M5;  // Timeframe
input int      InpMAPeriod           = 20;     // Moving average period
input int      InpRSIPeriod          = 14;     // RSI period
input double   InpRSIBuyMin           = 55.0;   // BUY needs RSI at least
input double   InpRSISellMax          = 45.0;   // SELL needs RSI at most
input double   InpSidewaysPoints      = 3.0;    // MA20 slope under this (points) = sideways

input group "=== Close ==="
input bool     InpUseBasketClose      = true;   // Close the whole book at the basket target
input double   InpBasketTargetPips     = 12.0;   // Basket target (pips of the summed profit)

input group "=== Account guards ==="
input double   InpDailyLossPercent   = 0.0;    // Daily loss limit (% of balance, 0 = off)
input int      InpSlippagePoints     = 30;     // Max slippage (points, market execution)
input long     InpMagic               = 20261211; // Magic number
input string   InpLogFile             = "XAU_PipScalper_log.csv"; // Trade log file in MQL5/Files

//--- globals
CTrade   trade;
int      hMA = INVALID_HANDLE;
int      hRSI = INVALID_HANDLE;
double   g_pip = 0.0;          // one pip in price (0.10 on XAUUSD)
double   g_units = 1.0;        // account units per quote unit (100 for USC)
double   g_dayStartBalance = 0.0;
int      g_day = -1;
bool     g_haltedToday = false;
int      g_lastMartingaleLevel = 0;
datetime g_lastBarTime = 0;

//+------------------------------------------------------------------+
double PipSize()
{
   double point = SymbolInfoDouble(_Symbol, SYMBOL_POINT);
   int digits = (int)SymbolInfoInteger(_Symbol, SYMBOL_DIGITS);
   // gold quotes 2 digits (0.01) and one pip there is 0.10, i.e. ten points;
   // 5 and 3 digit FX quotes follow the same ten-point rule
   if(digits == 2 || digits == 3 || digits == 5)
      return point * 10.0;
   return point;
}

//+------------------------------------------------------------------+
double AccountUnitsPerQuoteUnit()
{
   string currency = AccountInfoString(ACCOUNT_CURRENCY);
   if(currency == "USC")
      return 100.0;   // one US dollar is 100 US cents
   return 1.0;
}

//+------------------------------------------------------------------+
double LossPerLotInAccountUnits()
{
   double contract = SymbolInfoDouble(_Symbol, SYMBOL_TRADE_CONTRACT_SIZE);
   return InpStopLossPips * g_pip * contract * g_units;
}

//+------------------------------------------------------------------+
double NormalizeLot(double lot)
{
   double step = SymbolInfoDouble(_Symbol, SYMBOL_VOLUME_STEP);
   double minLot = SymbolInfoDouble(_Symbol, SYMBOL_VOLUME_MIN);
   double maxLot = SymbolInfoDouble(_Symbol, SYMBOL_VOLUME_MAX);
   if(step <= 0.0) step = 0.01;
   lot = MathFloor(lot / step) * step;
   if(lot < minLot) lot = minLot;
   if(lot > maxLot) lot = maxLot;
   if(lot > InpMaxLotPerTrade) lot = NormalizeLot(InpMaxLotPerTrade);
   return NormalizeDouble(lot, 2);
}

//+------------------------------------------------------------------+
//| The lot for the next order: the balance-based size, then the       |
//| martingale step, and nothing past the configured level 2.          |
//+------------------------------------------------------------------+
double NextLot(int &level, string &why)
{
   double balance = AccountInfoDouble(ACCOUNT_BALANCE);
   double lot = InpBaseLot;
   if(InpUseMoneyManagement)
   {
      double lossPerLot = LossPerLotInAccountUnits();
      if(lossPerLot > 0.0)
      {
         double riskMoney = balance * InpRiskPercent / 100.0;
         lot = riskMoney / lossPerLot;
      }
   }
   level = 0;
   why = "BASE";
   if(InpUseMartingale && g_lastMartingaleLevel > 0)
   {
      level = g_lastMartingaleLevel;
      if(level >= InpMartingaleMaxLevel)
      {
         why = "STOP_LEVEL_" + IntegerToString(InpMartingaleMaxLevel);
         return 0.0;   // stop here, no further level
      }
      level = level + 1;
      // the martingale works on the base lot, not on the balance-based size,
      // because doubling a 2%-risk size would break the 2% rule on its own
      lot = InpBaseLot * MathPow(InpMartingaleMult, level - 1);
      why = "MARTINGALE_LEVEL_" + IntegerToString(level);
   }
   return NormalizeLot(lot);
}

//--- close: the summed floating profit of the book reaches its target --------
double BasketProfit()
{
   double total = 0.0;
   for(int i = PositionsTotal() - 1; i >= 0; i--)
   {
      ulong ticket = PositionGetTicket(i);
      if(ticket == 0) continue;
      if(PositionGetInteger(POSITION_MAGIC) != InpMagic) continue;
      if(PositionGetString(POSITION_SYMBOL) != _Symbol) continue;
      total += PositionGetDouble(POSITION_PROFIT)
               + PositionGetDouble(POSITION_SWAP);
   }
   return total;
}

//--- close all: every position of this book leaves together ----------------
void CloseAll(string reason)
{
   int closed = 0;
   for(int i = PositionsTotal() - 1; i >= 0; i--)
   {
      ulong ticket = PositionGetTicket(i);
      if(ticket == 0) continue;
      if(PositionGetInteger(POSITION_MAGIC) != InpMagic) continue;
      if(PositionGetString(POSITION_SYMBOL) != _Symbol) continue;
      if(trade.PositionClose(ticket)) closed++;
      else Print("close refused on ", ticket, " retcode ", trade.ResultRetcode());
   }
   if(closed > 0)
   {
      PrintFormat("close all · %s · %d position(s) · basket %.2f USC",
                  reason, closed, BasketProfit());
      LogTrade("CLOSE_ALL", 0.0, 0.0, 0.0, 0.0, reason);
   }
}

//+------------------------------------------------------------------+
int CountMyPositions()
{
   int count = 0;
   for(int i = PositionsTotal() - 1; i >= 0; i--)
   {
      ulong ticket = PositionGetTicket(i);
      if(ticket == 0) continue;
      if(PositionGetInteger(POSITION_MAGIC) != InpMagic) continue;
      if(PositionGetString(POSITION_SYMBOL) != _Symbol) continue;
      count++;
   }
   return count;
}

//+------------------------------------------------------------------+
void LogTrade(string side, double lot, double price, double sl, double tp,
              string comment)
{
   int handle = FileOpen(InpLogFile, FILE_READ|FILE_WRITE|FILE_CSV|FILE_ANSI, ';');
   if(handle == INVALID_HANDLE)
   {
      Print("log file could not be opened: ", GetLastError());
      return;
   }
   FileSeek(handle, 0, SEEK_END);
   if(FileTell(handle) == 0)
      FileWrite(handle, "time", "symbol", "side", "lot", "price", "sl", "tp",
                "balance", "equity", "comment");
   FileWrite(handle, TimeToString(TimeCurrent(), TIME_DATE|TIME_SECONDS), _Symbol,
             side, DoubleToString(lot, 2), DoubleToString(price, _Digits),
             DoubleToString(sl, _Digits), DoubleToString(tp, _Digits),
             DoubleToString(AccountInfoDouble(ACCOUNT_BALANCE), 2),
             DoubleToString(AccountInfoDouble(ACCOUNT_EQUITY), 2), comment);
   FileClose(handle);
}

//+------------------------------------------------------------------+
//| One pip of trend on the MA20, and the RSI on the same closed bar. |
//| A flat MA20 is the sideways market the operator refuses to trade.  |
//+------------------------------------------------------------------+
bool ReadSignal(int &side, double &maNow, double &rsiNow,
                double &maSlopePoints)
{
   side = 0;
   double ma[], rsi[], close[];
   ArraySetAsSeries(ma, true);
   ArraySetAsSeries(rsi, true);
   ArraySetAsSeries(close, true);
   if(CopyBuffer(hMA, 0, 0, 6, ma) < 6) return false;
   if(CopyBuffer(hRSI, 0, 0, 4, rsi) < 4) return false;
   if(CopyClose(_Symbol, InpTimeframe, 0, 4, close) < 4) return false;

   double point = SymbolInfoDouble(_Symbol, SYMBOL_POINT);
   maNow = ma[1];
   rsiNow = rsi[1];
   maSlopePoints = (ma[1] - ma[4]) / point;
   if(MathAbs(maSlopePoints) < InpSidewaysPoints)
      return false;   // sideways market, no position

   bool crossedUp = close[1] > ma[1] && close[2] <= ma[2];
   bool crossedDown = close[1] < ma[1] && close[2] >= ma[2];
   if(crossedUp && rsiNow >= InpRSIBuyMin)
      side = 1;
   else if(crossedDown && rsiNow <= InpRSISellMax)
      side = -1;
   return side != 0;
}

//+------------------------------------------------------------------+
void ManageTrailing()
{
   if(!InpUseTrailing)
      return;
   double bid = SymbolInfoDouble(_Symbol, SYMBOL_BID);
   double ask = SymbolInfoDouble(_Symbol, SYMBOL_ASK);
   double trail = InpTrailPips * g_pip;
   double start = InpTrailStartPips * g_pip;
   for(int i = PositionsTotal() - 1; i >= 0; i--)
   {
      ulong ticket = PositionGetTicket(i);
      if(ticket == 0) continue;
      if(PositionGetInteger(POSITION_MAGIC) != InpMagic) continue;
      if(PositionGetString(POSITION_SYMBOL) != _Symbol) continue;

      long type = PositionGetInteger(POSITION_TYPE);
      double open = PositionGetDouble(POSITION_PRICE_OPEN);
      double sl = PositionGetDouble(POSITION_SL);
      double tp = PositionGetDouble(POSITION_TP);
      double newSL = sl;

      if(type == POSITION_TYPE_BUY)
      {
         if(bid - open >= start)
            newSL = NormalizeDouble(bid - trail, _Digits);
         if(newSL > sl && newSL < bid)
            trade.PositionModify(ticket, newSL, tp);
      }
      else if(type == POSITION_TYPE_SELL)
      {
         if(open - ask >= start)
            newSL = NormalizeDouble(ask + trail, _Digits);
         if((sl == 0.0 || newSL < sl) && newSL > ask)
            trade.PositionModify(ticket, newSL, tp);
      }
   }
}

//+------------------------------------------------------------------+
//| The operator's tight trail: the stop follows the price from fifteen |
//| points of profit and stays fifteen points behind it, moving again  |
//| on every point, so a trade is banked instead of given back. The    |
//| distance never sits inside what the broker accepts: it grows past  |
//| the spread plus the symbol's stop level plus two points.          |
//+------------------------------------------------------------------+
void RunTightTrailing(ulong magicNumber)
{
   if(!EnableTightTrail) return;

   double point     = SymbolInfoDouble(_Symbol, SYMBOL_POINT);
   int    digits    = (int)SymbolInfoInteger(_Symbol, SYMBOL_DIGITS);
   long   stopLevel = SymbolInfoInteger(_Symbol, SYMBOL_TRADE_STOPS_LEVEL);
   double ask       = SymbolInfoDouble(_Symbol, SYMBOL_ASK);
   double bid       = SymbolInfoDouble(_Symbol, SYMBOL_BID);
   double spreadPts = (ask - bid) / point;

   // Jarak minimal aman agar tidak ditolak broker (Spread + StopLevel + buffer 2 poin)
   double minAllowedPts = MathMax((double)TrailDistancePts, spreadPts + stopLevel + 2.0);
   double trailDist     = minAllowedPts * point;
   double startDist     = TrailStartPoints * point;
   double stepDist      = TrailStepPoints * point;

   for(int i = PositionsTotal() - 1; i >= 0; i--)
   {
      ulong ticket = PositionGetTicket(i);
      if(!PositionSelectByTicket(ticket)) continue;
      if(PositionGetString(POSITION_SYMBOL) != _Symbol) continue;
      if(magicNumber != 0 && PositionGetInteger(POSITION_MAGIC) != magicNumber) continue;

      long   type      = PositionGetInteger(POSITION_TYPE);
      double openPrice = PositionGetDouble(POSITION_PRICE_OPEN);
      double curSL     = PositionGetDouble(POSITION_SL);
      double curTP     = PositionGetDouble(POSITION_TP);

      if(type == POSITION_TYPE_BUY)
      {
         // Harga naik: geser SL merapat di bawah Bid
         if(bid - openPrice >= startDist)
         {
            double newSL = NormalizeDouble(bid - trailDist, digits);
            if(newSL > openPrice && (curSL == 0.0 || newSL - curSL >= stepDist))
            {
               trade.PositionModify(ticket, newSL, curTP);
            }
         }
      }
      else if(type == POSITION_TYPE_SELL)
      {
         // Harga turun: geser SL merapat di atas Ask
         if(openPrice - ask >= startDist)
         {
            double newSL = NormalizeDouble(ask + trailDist, digits);
            if(newSL < openPrice && (curSL == 0.0 || curSL - newSL >= stepDist))
            {
               trade.PositionModify(ticket, newSL, curTP);
            }
         }
      }
   }
}

//+------------------------------------------------------------------+
//| A loss of one closed position makes the next one a martingale      |
//| step; a win resets it to the base. Nothing past level 2.          |
//+------------------------------------------------------------------+
void UpdateMartingaleFromHistory()
{
   if(!HistorySelect(TimeCurrent() - 7 * 24 * 3600, TimeCurrent()))
      return;
   int total = HistoryDealsTotal();
   double lastProfit = 0.0;
   bool found = false;
   for(int i = total - 1; i >= 0; i--)
   {
      ulong ticket = HistoryDealGetTicket(i);
      if(ticket == 0) continue;
      if(HistoryDealGetString(ticket, DEAL_SYMBOL) != _Symbol) continue;
      if(HistoryDealGetInteger(ticket, DEAL_MAGIC) != InpMagic) continue;
      long entry = HistoryDealGetInteger(ticket, DEAL_ENTRY);
      if(entry != DEAL_ENTRY_OUT && entry != DEAL_ENTRY_INOUT) continue;
      lastProfit = HistoryDealGetDouble(ticket, DEAL_PROFIT)
                    + HistoryDealGetDouble(ticket, DEAL_SWAP)
                    + HistoryDealGetDouble(ticket, DEAL_COMMISSION);
      found = true;
      break;
   }
   if(!found)
   {
      g_lastMartingaleLevel = 0;
      return;
   }
   if(lastProfit < 0.0)
   {
      if(g_lastMartingaleLevel < InpMartingaleMaxLevel)
         g_lastMartingaleLevel = g_lastMartingaleLevel + 1;
   }
   else
   {
      g_lastMartingaleLevel = 0;
   }
}

//+------------------------------------------------------------------+
int OnInit()
{
   g_pip = PipSize();
   g_units = AccountUnitsPerQuoteUnit();
   if(g_pip <= 0.0)
   {
      Print("this symbol has no pip size");
      return INIT_FAILED;
   }
   trade.SetExpertMagicNumber(InpMagic);
   trade.SetDeviationInPoints(InpSlippagePoints);
   trade.SetTypeFillingBySymbol(_Symbol);   // HFM market execution

   hMA = iMA(_Symbol, InpTimeframe, InpMAPeriod, 0, MODE_SMA, PRICE_CLOSE);
   hRSI = iRSI(_Symbol, InpTimeframe, InpRSIPeriod, PRICE_CLOSE);
   if(hMA == INVALID_HANDLE || hRSI == INVALID_HANDLE)
   {
      Print("indicator handle failed");
      return INIT_FAILED;
   }
   g_dayStartBalance = AccountInfoDouble(ACCOUNT_BALANCE);
   MqlDateTime tm;
   TimeToStruct(TimeCurrent(), tm);
   g_day = tm.day_of_year;
   PrintFormat("XAU pip scalper v2.00 · %s · pip %.2f · tp %.0f pip · sl %.0f pip · "
               "lots %.2f (risk %.1f%%) · martingale up to level %d · max %d positions",
               _Symbol, g_pip, InpTakeProfitPips, InpStopLossPips, InpBaseLot,
               InpRiskPercent, InpMartingaleMaxLevel, InpMaxPositions);
   return INIT_SUCCEEDED;
}

//+------------------------------------------------------------------+
void OnDeinit(const int reason)
{
   if(hMA != INVALID_HANDLE) IndicatorRelease(hMA);
   if(hRSI != INVALID_HANDLE) IndicatorRelease(hRSI);
}

//+------------------------------------------------------------------+
void OnTick()
{
   // a new server day resets the daily loss guard
   MqlDateTime tm;
   TimeToStruct(TimeCurrent(), tm);
   if(tm.day_of_year != g_day)
   {
      g_day = tm.day_of_year;
      g_dayStartBalance = AccountInfoDouble(ACCOUNT_BALANCE);
      g_haltedToday = false;
      Print("new server day · daily loss guard reset · balance ",
            DoubleToString(g_dayStartBalance, 2));
   }

   // the daily loss limit is measured on equity, so floating loss counts too
   double equity = AccountInfoDouble(ACCOUNT_EQUITY);
   double lossLimit = g_dayStartBalance * InpDailyLossPercent / 100.0;
   // 0 turns the daily guard off: the operator keeps the book running all day
   if(InpDailyLossPercent > 0 && !g_haltedToday && (g_dayStartBalance - equity) >= lossLimit)
   {
      g_haltedToday = true;
      PrintFormat("daily loss limit %.2f reached (equity %.2f from %.2f) - "
                  "no more entries today", lossLimit, equity, g_dayStartBalance);
   }

   ManageTrailing();
   // the tight trail runs after the wide one: it always sits closer, so the
   // wide trail can never loosen a stop this one has already pulled up
   RunTightTrailing(InpMagic);

   // the basket target: the whole book banks together once the summed
   // floating profit reaches 12 pips, without waiting for a giveback
   if(InpUseBasketClose && CountMyPositions() > 0)
   {
      // the basket profit is in the account currency, so the target converts
      // pips through the contract size and the base lot: 12 pips on 0.01 lot of
      // XAUUSD is 12 x 0.10 x 0.01 oz = 1.20 USC
      double contract = SymbolInfoDouble(_Symbol, SYMBOL_TRADE_CONTRACT_SIZE);
      double basketTarget = InpBasketTargetPips * g_pip * InpBaseLot * contract * g_units;
      if(BasketProfit() >= basketTarget)
         CloseAll("BASKET_TP");
   }

   // one order per closed bar at most
   datetime barTime = (datetime)SeriesInfoInteger(_Symbol, InpTimeframe, SERIES_LASTBAR_DATE);
   if(barTime == g_lastBarTime)
      return;
   g_lastBarTime = barTime;

   if(g_haltedToday)
      return;

   UpdateMartingaleFromHistory();

   int side = 0;
   double maNow = 0.0, rsiNow = 0.0, maSlope = 0.0;
   if(!ReadSignal(side, maNow, rsiNow, maSlope))
      return;   // sideways or no cross: no position

   int open = CountMyPositions();
   if(open >= InpMaxPositions)
      return;

   int level = 0;
   string why = "";
   double lot = NextLot(level, why);
   if(lot <= 0.0)
   {
      Print("martingale stop at level ", InpMartingaleMaxLevel, " - no entry");
      return;
   }

   int spreadPoints = (int)((SymbolInfoDouble(_Symbol, SYMBOL_ASK)
                            - SymbolInfoDouble(_Symbol, SYMBOL_BID))
                           / SymbolInfoDouble(_Symbol, SYMBOL_POINT));
   if(spreadPoints > 60)
   {
      Print("spread ", spreadPoints, " points is too wide - no entry");
      return;
   }

   double tpDistance = InpTakeProfitPips * g_pip;
   double slDistance = InpStopLossPips * g_pip;
   double price = 0.0, sl = 0.0, tp = 0.0;
   string sideText = "";
   if(side == 1)
   {
      price = SymbolInfoDouble(_Symbol, SYMBOL_ASK);
      sl = NormalizeDouble(price - slDistance, _Digits);
      tp = NormalizeDouble(price + tpDistance, _Digits);
      sideText = "BUY";
      if(!trade.Buy(lot, _Symbol, price, sl, tp, "pip scalper"))
      {
         Print("BUY refused retcode ", trade.ResultRetcode(), " ", trade.ResultRetcodeDescription());
         return;
      }
   }
   else
   {
      price = SymbolInfoDouble(_Symbol, SYMBOL_BID);
      sl = NormalizeDouble(price + slDistance, _Digits);
      tp = NormalizeDouble(price - tpDistance, _Digits);
      sideText = "SELL";
      if(!trade.Sell(lot, _Symbol, price, sl, tp, "pip scalper"))
      {
         Print("SELL refused retcode ", trade.ResultRetcode(), " ", trade.ResultRetcodeDescription());
         return;
      }
   }
   LogTrade(sideText, lot, price, sl, tp, why);
   PrintFormat("%s %.2f at %.2f · sl %.2f · tp %.2f · (%s) · ma20 %.2f slope %.0f pts rsi %.1f",
               sideText, lot, price, sl, tp, why, maNow, maSlope, rsiNow);
}
//+------------------------------------------------------------------+
