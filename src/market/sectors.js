'use strict';

/**
 * Sector map for the stock universe (port of the X-Ray `sectors.py`).
 *
 * NIFTY_50 is an index basket, not a sector: it is reported as its own group but never used
 * as a stock's sector. A stock's sector is the first non-index group it appears in; stocks
 * that only appear in NIFTY_50 fall into OTHERS.
 */

const SECTOR_DEFINITIONS = Object.freeze({
  METAL: [
    'ADANIENT', 'APLAPOLLO', 'BHARATFORG', 'COALINDIA',
    'HINDALCO', 'HINDZINC', 'JSWSTEEL', 'JINDALSTEL', 'NMDC',
    'NATIONALUM', 'SAIL', 'TATASTEEL', 'VEDL',
  ],
  REALTY: [
    'PHOENIXLTD', 'GODREJPROP', 'LODHA', 'OBEROIRLTY', 'DLF',
    'PRESTIGE', 'NBCC', 'RVNL',
  ],
  ENERGY: [
    'RELIANCE', 'ONGC', 'IOC', 'BPCL', 'OIL', 'NTPC', 'POWERGRID',
    'POWERINDIA', 'TATAPOWER', 'JSWENERGY', 'ADANIGREEN', 'ADANIENSOL', 'ADANIPOWER',
    'NHPC', 'IREDA', 'SUZLON', 'INOXWIND', 'WAAREEENER', 'PREMIERENE',
    'PETRONET', 'GAIL', 'HINDPETRO', 'ENRIN', 'GVT&D',
  ],
  AUTO: [
    'BOSCHLTD', 'TIINDIA', 'HEROMOTOCO', 'M&M', 'EICHERMOT',
    'BAJAJ-AUTO', 'ASHOKLEY', 'MARUTI', 'TVSMOTOR', 'MOTHERSON',
    'SONACOMS', 'UNOMINDA', 'TMPV', 'HYUNDAI', 'AMBER', 'ATHERENERG', 'FORCEMOT',
  ],
  IT: [
    'INFY', 'TCS', 'HCLTECH', 'WIPRO', 'TECHM', 'LTM', 'MPHASIS',
    'KPITTECH', 'COFORGE', 'PERSISTENT', 'TATAELXSI', 'OFSS', 'CAMS',
    'NAUKRI', 'KAYNES', 'SAGILITY', 'SYRMA',
  ],
  PHARMA: [
    'CIPLA', 'ALKEM', 'BIOCON', 'DRREDDY', 'MANKIND', 'TORNTPHARM',
    'ZYDUSLIFE', 'DIVISLAB', 'LUPIN', 'LAURUSLABS', 'FORTIS', 'AUROPHARMA',
    'GLENMARK', 'SUNPHARMA', 'MAXHEALTH', 'APOLLOHOSP',
  ],
  FMCG: [
    'HINDUNILVR', 'ITC', 'NESTLEIND', 'BRITANNIA', 'DABUR', 'MARICO',
    'COLPAL', 'GODREJCP', 'TATACONSUM', 'PATANJALI', 'UNITDSPR', 'RADICO',
    'VBL', 'DMART', 'NYKAA', 'ETERNAL', 'SWIGGY', 'TITAN', 'TRENT',
    'VMM', 'KALYANKJIL', 'JUBLFOOD', 'ASIANPAINT', 'GODFRYPHLP',
  ],
  CEMENT: [
    'ULTRACEMCO', 'SHREECEM', 'AMBUJACEM', 'GRASIM', 'ASTRAL',
    'PIDILITIND', 'SUPREMEIND',
  ],
  FINSERVICE: [
    'BAJFINANCE', 'BAJAJFINSV', 'ICICILIFE', 'ICICIGI', 'SBILIFE',
    'HDFCLIFE', 'LICI', 'LICHSGFIN', 'PNBHOUSING', 'MUTHOOTFIN', 'MANAPPURAM',
    'CHOLAFIN', 'PFC', 'RECLTD', 'MOTILALOFS', 'HDFCAMC', '360ONE', 'KFINTECH',
    'PAYTM', 'POLICYBZR', 'SBICARD', 'JIOFIN', 'SHRIRAMFIN', 'ANGELONE',
    'BSE', 'CDSL', 'MCX', 'IRFC', 'ABCAPITAL', 'LTF', 'MFSL', 'ANANDRATHI',
    'NAM-INDIA', 'IEX',
  ],
  BANK: [
    'HDFCBANK', 'ICICIBANK', 'AXISBANK', 'KOTAKBANK', 'IDFCFIRSTB', 'FEDERALBNK',
    'INDUSINDBK', 'AUBANK', 'BANDHANBNK', 'RBLBANK', 'YESBANK', 'CUB',
    'KARURVYSYA', 'UJJIVANSFB',
  ],
  PSUBANK: [
    'SBIN', 'PNB', 'BANKBARODA', 'CANBK', 'UNIONBANK', 'BANKINDIA', 'INDIANB',
    'MAHABANK',
  ],
  DURABLES: [
    'INDUSTOWER', 'HAVELLS', 'KEI', 'POLYCAB', 'CROMPTON', 'VOLTAS', 'PGEL',
    'DIXON', 'SRF', 'NAVINFLUOR', 'IDEA',
    'BHARTIARTL',   // telecom, with IDEA and INDUSTOWER (user choice; it was alone in OTHERS)
  ],
  LOGISTICS: [
    'CONCOR', 'DELHIVERY', 'INDIGO', 'INDHOTEL', 'BLUESTARCO',
    'GMRAIRPORT', 'PAGEIND', 'UPL', 'ADANIPORTS', 'PIIND', 'COROMANDEL',
  ],
  DEFENCE: [
    'ABB', 'BEL', 'BDL', 'BHEL', 'CGPOWER', 'CUMMINSIND', 'HAL', 'LT',
    'MAZDOCK', 'COCHINSHIP', 'SIEMENS', 'SOLARINDS', 'DATAPATTNS',
  ],
  NIFTY_50: [
    'ADANIENT', 'APOLLOHOSP', 'ASIANPAINT', 'AXISBANK', 'BAJAJ-AUTO', 'BAJFINANCE',
    'BAJAJFINSV', 'BEL', 'BHARTIARTL', 'BPCL', 'CIPLA', 'COALINDIA', 'DRREDDY',
    'EICHERMOT', 'GRASIM', 'HCLTECH', 'HDFCBANK', 'HDFCLIFE', 'HINDALCO',
    'HINDUNILVR', 'ICICIBANK', 'INFY', 'INDIGO', 'ITC', 'JIOFIN', 'JSWSTEEL',
    'KOTAKBANK', 'LT', 'M&M', 'MARUTI', 'MAXHEALTH', 'NESTLEIND', 'NTPC', 'ONGC',
    'POWERGRID', 'RELIANCE', 'SBILIFE', 'SHRIRAMFIN', 'SBIN', 'SUNPHARMA', 'TCS',
    'TATACONSUM', 'TATASTEEL', 'TECHM', 'TITAN', 'TRENT', 'ULTRACEMCO', 'WIPRO',
    'TMPV', 'ETERNAL',
  ],
});

const INDEX_GROUPS = new Set(['NIFTY_50']);
const OTHERS = 'OTHERS';

function build() {
  const sectorOf = new Map();
  for (const [name, members] of Object.entries(SECTOR_DEFINITIONS)) {
    if (INDEX_GROUPS.has(name)) continue;
    for (const sym of members) {
      if (!sectorOf.has(sym)) sectorOf.set(sym, name);
    }
  }
  const nifty = new Set(SECTOR_DEFINITIONS.NIFTY_50 || []);
  for (const sym of nifty) {
    if (!sectorOf.has(sym)) sectorOf.set(sym, OTHERS);
  }
  return { sectorOf, allSymbols: [...sectorOf.keys()].sort(), nifty };
}

const { sectorOf: SECTOR_OF, allSymbols: ALL_SYMBOLS, nifty: NIFTY50 } = build();

const SECTORS = [
  ...Object.keys(SECTOR_DEFINITIONS).filter(n => !INDEX_GROUPS.has(n)),
  ...([...SECTOR_OF.values()].includes(OTHERS) ? [OTHERS] : []),
];

const DISPLAY_NAMES = { PSUBANK: 'PSU BANK', FINSERVICE: 'FIN SERVICE', NIFTY_50: 'NIFTY 50' };

function displayName(sector) {
  return DISPLAY_NAMES[sector] || sector;
}

/** Display sector for a symbol (e.g. 'PSU BANK'), or null when it is not in the universe. */
function sectorFor(symbol) {
  const raw = SECTOR_OF.get(String(symbol || '').toUpperCase());
  return raw ? displayName(raw) : null;
}

module.exports = {
  SECTOR_DEFINITIONS,
  INDEX_GROUPS,
  OTHERS,
  SECTOR_OF,
  ALL_SYMBOLS,
  NIFTY50,
  SECTORS,
  displayName,
  sectorFor,
};
