/**
 * Common public counterions with at least MIN_HEAVY_ATOMS heavy atoms, by InChIKey first block (as
 * PubChem gives them, 12-08). An import skips them beside another large fragment, so a salt lists
 * its drug and not, say, pamoic acid; on their own they are listed like anything else (#105).
 */
export const COUNTERIONS: ReadonlyMap<string, string> = new Map([
  ['WLJNZVDCPSBLRP', 'pamoic acid'],
  ['JOXIMZWYDAKGHI', 'p-toluenesulfonic acid (tosylate)'],
  ['SRSXLGNVWSONIS', 'benzenesulfonic acid (besylate)'],
  ['VZCYOOQTPOCHFL', 'maleic and fumaric acid'],
  ['FEWJPZIEWOKRBE', 'tartaric acid'],
  ['KRKNYBCHXYNGOX', 'citric acid'],
  ['KDYFGRWQOYBRFD', 'succinic acid'],
  ['WPYMKLBDIGXBTP', 'benzoic acid'],
  ['BJEPYKJPYRNKOW', 'malic acid'],
  ['KVBGVZZKJNLNJU', '2-naphthalenesulfonic acid (napsylate)'],
  ['AFAXGSQYZLGZPG', '1,2-ethanedisulfonic acid (edisylate)'],
  ['MIOPJNTWMNEORI', 'camphorsulfonic acid (camsylate)'],
  ['LENZDBCJOHFCAS', 'tromethamine'],
  ['MBBZMMPHUWSWHV', 'meglumine'],
  ['YGSDEFSMJLZEOE', 'salicylic acid'],
  ['SJJCQDRGABAVBB', '1-hydroxy-2-naphthoic acid (xinafoate)'],
  ['QIAFMBKCNZACKA', 'hippuric acid'],
  ['RGHNJXZEOKUKBD', 'gluconic acid'],
  ['KDXKERNSBIXSRK', 'lysine'],
  ['ODKSFYDXXFIFQN', 'arginine'],
  ['QIQXTHQIDYTFRH', 'stearic acid'],
  ['IPCSVZSSVZVIGE', 'palmitic acid'],
  ['ZQPPMHVWECSIRJ', 'oleic acid'],
  ['JUHORIMYRDESRB', 'benzathine'],
  ['WNLRTRBMVRJNCN', 'adipic acid'],
]);
