//+------------------------------------------------------------------+
//|  BOOK 2 ONLY - the pip scalper, nothing else                     |
//|  XAUUSD247c · this is the part of XAU_PipScalper_v2.mq5 that book  |
//|  2 runs. The rest of that file is the same code with its defaults. |
//+------------------------------------------------------------------+
#property copyright "REYBOT - book 2 pip scalper"

input double InpBaseLot            = 0.01;   // Base lot
input bool   InpUseMoneyManagement  = true;   // Size the lot from the balance
input double InpRiskPercent         = 2.0;    // Max risk per trade (% of balance)
input double InpMaxLotPerTrade        = 0.50;   // Hard lot cap per order

input double InpTakeProfitPips       = 12.0;   // Take profit (pips)
input double InpStopLossPips         = 6.0;    // Stop loss (pips)

input bool   InpUseMartingale        = true;   // Martingale on
input double InpMartingaleMult        = 2.0;    // 0.01 -> 0.02
input int    InpMartingaleMaxLevel    = 2;      // Stop at this level, no further
input int    InpMaxPositions          = 3;      // Max open positions

input bool   InpUseTrailing          = true;   // Trailing on
input double InpTrailStartPips         = 8.0;    // Start after +8 pips
input double InpTrailPips              = 4.0;    // Trail 4 pips behind

input ENUM_TIMEFRAMES InpTimeframe    = PERIOD_M5;
input int    InpMAPeriod               = 20;     // MA 20
input int    InpRSIPeriod               = 14;     // RSI 14
input double InpRSIBuyMin                 = 55.0;   // BUY needs RSI >= 55
input double InpRSISellMax                = 45.0;   // SELL needs RSI <= 45
input double InpSidewaysPoints        = 3.0;    // Flat MA20 under 3 pts = sideways

input double InpDailyLossPercent      = 5.0;    // Daily loss limit (% of balance)
input int    InpSlippagePoints         = 30;     // Market execution slippage
input long   InpMagic                   = 20261211;

//--- one pip in price: ten points on a 2, 3 or 5 digit quote ---------
double PipSize()
{
   double point = SymbolInfoDouble(_Symbol, SYMBOL_POINT);
   int digits = (int)SymbolInfoInteger(_Symbol, SYMBOL_DIGITS);
   if(digits == 2 || digits == 3 || digits == 5)
      return point * 10.0;   // XAUUSD: 1 pip = 0.10
   return point;
}

//--- entry: MA20 break on the closed M5 candle, RSI confirms -------------
bool ReadSignal(int &side, double &maNow, double &rsiNow, double &maSlopePoints)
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
      return false;   // sideways market: no position

   bool crossedUp = close[1] > ma[1] && close[2] <= ma[2];
   bool crossedDown = close[1] < ma[1] && close[2] >= ma[2];
   if(crossedUp && rsiNow >= InpRSIBuyMin)
      side = 1;
   else if(crossedDown && rsiNow <= InpRSISellMax)
      side = -1;
   return side != 0;
}

//--- the lot for the next order: 2% of the balance, then martingale -------
double NextLot(int &level, string &why)
{
   double balance = AccountInfoDouble(ACCOUNT_BALANCE);
   double lot = InpBaseLot;
   if(InpUseMoneyManagement)
   {
      double contract = SymbolInfoDouble(_Symbol, SYMBOL_TRADE_CONTRACT_SIZE);
      double units = AccountInfoString(ACCOUNT_CURRENCY) == "USC" ? 100.0 : 1.0;
      double lossPerLot = InpStopLossPips * PipSize() * contract * units;
      if(lossPerLot > 0.0)
         lot = (balance * InpRiskPercent / 100.0) / lossPerLot;
   }
   level = 0;
   why = "BASE";
   if(InpUseMartingale && g_lastMartingaleLevel > 0)
   {
      level = g_lastMartingaleLevel;
      if(level >= InpMartingaleMaxLevel)
      {
         why = "STOP_LEVEL_" + IntegerToString(InpMartingaleMaxLevel);
         return 0.0;   // STOP at level 2, no further order
      }
      level = level + 1;
      lot = InpBaseLot * MathPow(InpMartingaleMult, level - 1);   // 0.01 -> 0.02
      why = "MARTINGALE_LEVEL_" + IntegerToString(level);
   }
   return NormalizeLot(lot);
}

//--- trailing: after +8 pips the stop follows 4 pips behind --------------
void ManageTrailing()
{
   if(!InpUseTrailing) return;
   double bid = SymbolInfoDouble(_Symbol, SYMBOL_BID);
   double ask = SymbolInfoDouble(_Symbol, SYMBOL_ASK);
   double trail = InpTrailPips * PipSize();
   double start = InpTrailStartPips * PipSize();
   for(int i = PositionsTotal() - 1; i >= 0; i--)
   {
      ulong ticket = PositionGetTicket(i);
      if(ticket == 0) continue;
      long type = PositionGetInteger(POSITION_TYPE);
      double open = PositionGetDouble(POSITION_PRICE_OPEN);
      double sl = PositionGetDouble(POSITION_SL);
      double tp = PositionGetDouble(POSITION_TP);
      double newSL = sl;
      if(type == POSITION_TYPE_BUY)
      {
         if(bid - open >= start) newSL = NormalizeDouble(bid - trail, _Digits);
         if(newSL > sl && newSL < bid) trade.PositionModify(ticket, newSL, tp);
      }
      else if(type == POSITION_TYPE_SELL)
      {
         if(open - ask >= start) newSL = NormalizeDouble(ask + trail, _Digits);
         if((sl == 0.0 || newSL < sl) && newSL > ask)
            trade.PositionModify(ticket, newSL, tp);
      }
   }
}

//--- the daily guard: 5% of the balance, measured on equity ---------------
bool DailyGuardHit()
{
   double equity = AccountInfoDouble(ACCOUNT_EQUITY);
   double lossLimit = g_dayStartBalance * InpDailyLossPercent / 100.0;
   return (g_dayStartBalance - equity) >= lossLimit;
}
