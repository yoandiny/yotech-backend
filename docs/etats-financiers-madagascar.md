# États financiers annuels — référentiel malgache (PCG 2005 / SYSCOHADA)

Ce que la comptabilité de YoTech doit produire, et comment l’application le restitue.

## Cadre

- **Loi n° 2004-036 du 1er octobre 2004 relative aux normes comptables** : Madagascar adopte le
  référentiel SYSCOHADA (OHADA) comme référentiel comptable de référence.
- **PCG 2005 (Plan Comptable Général, MEF)** : adaptation malgache (plan de comptes, structures
  d’états) — c’est ce plan qui est chargé dans `src/data/pcgSyscohada.js` (référentiel `PCG-MG-2005`).
- Les états financiers annuels attendus sont au nombre de **quatre** :
  1. **Bilan** (actif / passif)
  2. **Compte de résultat**
  3. **Tableau des flux de trésorerie (TAFIRE)**
  4. **Notes annexes**
- Présentation comparative **N / N-1** obligatoire.
- Les petites entités peuvent relever du **Système Minimal de Trésorerie (SMT)** (états simplifiés).
  L’application produit aujourd’hui le **Système Normal** (comptabilité d’engagement, plan de comptes complet).

## Ce que produit `GET /accounting/reports/statements`

| Bloc | Contenu |
|---|---|
| `pnl` | Compte de résultat par nature (produits / charges), total produits, total charges, résultat, **+ `previous`** |
| `balance` | Bilan actif / passif avec totaux, contrôle d’équilibre, **+ `previous`** |
| `sig` | Soldes intermédiaires de gestion : marge commerciale, production, consommations intermédiaires, valeur ajoutée, EBE, résultat d’exploitation, résultat financier, RAO, résultat exceptionnel, résultat net (N, N-1, variation) |
| `tafire` | Flux d’exploitation / investissement / financement, trésorerie ouverture / clôture, variation calculée vs constatée, écart de contrôle |
| `notes` | Note 1 règles et méthodes, Note 2 immobilisations, Note 3 capitaux propres, Note 4 créances et dettes, Note 5 trésorerie, Note 6 engagements hors bilan |
| `period` | Bornes de l’exercice et bornes de l’exercice de comparaison |
| `standard` / `documents` | Référentiel actif et liste des états |

### Règles de construction (codes de comptes)

- Marge commerciale = `707` − (`607` + `608`) + `609`
- Production = `701`, `704`, `705`, `706`, `708`, `709`
- Consommations intermédiaires = classes `60`, `61`, `62` hors marchandises
- Valeur ajoutée = marge commerciale + production − consommations intermédiaires
- EBE = VA + `74` − `63` − `64`
- Résultat d’exploitation = EBE − `681` + `78`/`79` + `75` − `65`
- Résultat financier = `76` − `66` · Résultat exceptionnel = `77` − `67`
- Résultat net = RE + RF + REX − `69`
- TAFIRE : flux d’exploitation = résultat net + dotations nettes − variation du BFR ;
  investissement = −(variation des immobilisations nettes + dotations nettes) ;
  financement = variation des capitaux propres + variation des dettes financières.
  Un **écart de contrôle** est calculé face à la variation réelle de trésorerie.

## Limites connues

- Le TAFIRE est une version simplifiée (pas de détail cessions/cessions d’immobilisations).
- Les notes annexes sont générées automatiquement : elles ne remplacent pas les informations
  qualitatives à saisir (événements significatifs, litiges, effectif).
- Le **SMT** (états simplifiés) n’est pas encore produit.
