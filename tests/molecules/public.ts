// Public molecules only (CLAUDE.md). SMILES and InChIKeys as PubChem publishes them (12-08).
export const ASPIRIN = 'CC(=O)Oc1ccccc1C(=O)O';
export const ASPIRIN_SPELLINGS = [ASPIRIN, 'OC(=O)c1ccccc1OC(C)=O', 'O=C(O)c1ccccc1OC(=O)C'];
export const SODIUM_ASPIRINATE = 'CC(=O)Oc1ccccc1C(=O)[O-].[Na+]';
export const ACETAMINOPHEN_SPELLINGS = [
  'CC(=O)Nc1ccc(O)cc1',
  'Oc1ccc(NC(C)=O)cc1',
  'O=C(C)Nc1ccc(cc1)O',
];
export const CAFFEINE = 'Cn1cnc2c1c(=O)n(C)c(=O)n2C';
export const CAFFEINE_SPELLINGS = [
  CAFFEINE,
  'CN1C=NC2=C1C(=O)N(C)C(=O)N2C',
  'O=C1N(C)C(=O)c2c(ncn2C)N1C',
];
export const IBUPROFEN = 'CC(C)Cc1ccc(cc1)C(C)C(=O)O';
/** Ibuprofen with one stereo centre (atom 10), and as CXSMILES with an enhanced stereo group. */
export const STEREO_IBUPROFEN = 'CC(C)Cc1ccc(cc1)[C@@H](C)C(=O)O';
export const IBUPROFEN_CX = `${STEREO_IBUPROFEN} |&1:10|`;
/** Aspirin as RDKit 2026.03's MolToCXSmiles writes it after reading a molfile: 2D coordinates. */
export const ASPIRIN_COORDS =
  'CC(=O)Oc1ccccc1C(=O)O |(-3.8123,-1.2868,;-2.6987,-0.2818,;-3.0122,1.185,;-1.2716,-0.7438,;-0.158,0.2612,;-0.4715,1.7281,;0.642,2.733,;2.0691,2.2711,;2.3827,0.8043,;1.2691,-0.2007,;1.5826,-1.6676,;3.0097,-2.1295,;0.469,-2.6725,)|';
export const S_IBUPROFEN = 'C[C@H](C(=O)O)c1ccc(CC(C)C)cc1';
export const R_IBUPROFEN = 'C[C@@H](C(=O)O)c1ccc(CC(C)C)cc1';
export const HYDROXYZINE = 'C1CN(CCN1CCOCCO)C(C2=CC=CC=C2)C3=CC=C(C=C3)Cl';
const PAMOIC_ACID = 'C1=CC=C2C(=C1)C=C(C(=C2CC3=C(C(=CC4=CC=CC=C43)C(=O)O)O)O)C(=O)O';
/** PubChem CID 25096: its counterion (29 heavy atoms) is larger than the drug (26). */
export const HYDROXYZINE_PAMOATE = `${HYDROXYZINE}.${PAMOIC_ACID}`;

/** [name, PubChem's SMILES, the InChIKey first block of each fragment]. */
export const GOLDEN: readonly (readonly [string, string, readonly string[]])[] = [
  ['aspirin', 'CC(=O)OC1=CC=CC=C1C(=O)O', ['BSYNRYMUTXBXSQ']],
  ['acetaminophen', 'CC(=O)NC1=CC=C(C=C1)O', ['RZVAJINKPMORJF']],
  ['caffeine', 'CN1C=NC2=C1C(=O)N(C(=O)N2C)C', ['RYYVLZVUVIJVGH']],
  ['ibuprofen', 'CC(C)CC1=CC=C(C=C1)C(C)C(=O)O', ['HEFNNWSXXWATRW']],
  ['dexibuprofen', 'C[C@@H](C1=CC=C(C=C1)CC(C)C)C(=O)O', ['HEFNNWSXXWATRW']],
  ['hydroxyzine pamoate', HYDROXYZINE_PAMOATE, ['ZQDWXGKKHFNSQK', 'WLJNZVDCPSBLRP']],
];

/** Pairs of one compound written two ways, which a key should merge. */
export const ALIKE: readonly (readonly [string, string, string])[] = [
  ['salt: aspirin, sodium aspirinate', ASPIRIN, SODIUM_ASPIRINATE],
  ['salt: an amine, its HCl salt', 'CN(C)CCc1ccccc1', 'C[NH+](C)CCc1ccccc1.[Cl-]'],
  ['stereo: L-, D-alanine', 'C[C@@H](N)C(=O)O', 'C[C@H](N)C(=O)O'],
  ['tautomer: 2-pyridone', 'Oc1ccccn1', 'O=c1cccc[nH]1'],
  ['tautomer: 4-pyridone', 'Oc1ccncc1', 'O=c1cc[nH]cc1'],
  ['tautomer: uracil', 'O=c1cc[nH]c(=O)[nH]1', 'Oc1ccnc(O)n1'],
  ['tautomer: guanine', 'Nc1nc2[nH]cnc2c(=O)[nH]1', 'Nc1nc(O)c2[nH]cnc2n1'],
  ['tautomer: 4-methylimidazole', 'Cc1c[nH]cn1', 'Cc1cnc[nH]1'],
  ['tautomer: 5-methyltetrazole', 'Cc1nn[nH]n1', 'Cc1n[nH]nn1'],
  ['tautomer: 2-aminopyridine, its imine', 'Nc1ccccn1', 'N=c1cccc[nH]1'],
  ['tautomer: acetamide, its imidic acid', 'CC(N)=O', 'CC(O)=N'],
];

/** Carbon keto/enol pairs: standard InChI keeps them apart, the documented gap (decision 39). */
export const APART: readonly (readonly [string, string, string])[] = [
  ['acetone keto/enol', 'CC(C)=O', 'CC(O)=C'],
  ['acetylacetone keto/enol', 'CC(=O)CC(C)=O', 'CC(O)=CC(C)=O'],
  ['phenol, its dienone', 'Oc1ccccc1', 'O=C1C=CC=CC1'],
];

/** Common counterions as PubChem gives them (12-08): name, SMILES, InChIKey first block. */
export const COUNTERION_SMILES: readonly (readonly [string, string, string])[] = [
  [
    'pamoic acid',
    'C1=CC=C2C(=C1)C=C(C(=C2CC3=C(C(=CC4=CC=CC=C43)C(=O)O)O)O)C(=O)O',
    'WLJNZVDCPSBLRP',
  ],
  ['p-toluenesulfonic acid', 'CC1=CC=C(C=C1)S(=O)(=O)O', 'JOXIMZWYDAKGHI'],
  ['benzenesulfonic acid', 'C1=CC=C(C=C1)S(=O)(=O)O', 'SRSXLGNVWSONIS'],
  ['maleic acid', 'C(=C\\C(=O)O)\\C(=O)O', 'VZCYOOQTPOCHFL'],
  ['fumaric acid', 'C(=C/C(=O)O)\\C(=O)O', 'VZCYOOQTPOCHFL'],
  ['tartaric acid', '[C@@H]([C@H](C(=O)O)O)(C(=O)O)O', 'FEWJPZIEWOKRBE'],
  ['citric acid', 'C(C(=O)O)C(CC(=O)O)(C(=O)O)O', 'KRKNYBCHXYNGOX'],
  ['succinic acid', 'C(CC(=O)O)C(=O)O', 'KDYFGRWQOYBRFD'],
  ['benzoic acid', 'C1=CC=C(C=C1)C(=O)O', 'WPYMKLBDIGXBTP'],
  ['malic acid', 'C(C(C(=O)O)O)C(=O)O', 'BJEPYKJPYRNKOW'],
  ['2-naphthalenesulfonic acid', 'C1=CC=C2C=C(C=CC2=C1)S(=O)(=O)O', 'KVBGVZZKJNLNJU'],
  ['1,2-ethanedisulfonic acid', 'C(CS(=O)(=O)O)S(=O)(=O)O', 'AFAXGSQYZLGZPG'],
  ['camphorsulfonic acid', 'CC1([C@@H]2CC[C@]1(C(=O)C2)CS(=O)(=O)O)C', 'MIOPJNTWMNEORI'],
  ['tromethamine', 'C(C(CO)(CO)N)O', 'LENZDBCJOHFCAS'],
  ['meglumine', 'CNC[C@@H]([C@H]([C@@H]([C@@H](CO)O)O)O)O', 'MBBZMMPHUWSWHV'],
  ['salicylic acid', 'C1=CC=C(C(=C1)C(=O)O)O', 'YGSDEFSMJLZEOE'],
  ['1-hydroxy-2-naphthoic acid', 'C1=CC=C2C(=C1)C=CC(=C2O)C(=O)O', 'SJJCQDRGABAVBB'],
  ['hippuric acid', 'C1=CC=C(C=C1)C(=O)NCC(=O)O', 'QIAFMBKCNZACKA'],
  ['gluconic acid', 'C([C@H]([C@H]([C@@H]([C@H](C(=O)O)O)O)O)O)O', 'RGHNJXZEOKUKBD'],
  ['lysine', 'C(CCN)C[C@@H](C(=O)O)N', 'KDXKERNSBIXSRK'],
  ['arginine', 'C(C[C@@H](C(=O)O)N)CN=C(N)N', 'ODKSFYDXXFIFQN'],
  ['stearic acid', 'CCCCCCCCCCCCCCCCCC(=O)O', 'QIQXTHQIDYTFRH'],
  ['palmitic acid', 'CCCCCCCCCCCCCCCC(=O)O', 'IPCSVZSSVZVIGE'],
  ['oleic acid', 'CCCCCCCC/C=C\\CCCCCCCC(=O)O', 'ZQPPMHVWECSIRJ'],
  ['benzathine', 'C1=CC=C(C=C1)CNCCNCC2=CC=CC=C2', 'JUHORIMYRDESRB'],
  ['adipic acid', 'C(CCC(=O)O)CC(=O)O', 'WNLRTRBMVRJNCN'],
];
