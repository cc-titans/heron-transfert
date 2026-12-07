# heron-transfert

Function Azure (Node 20, modèle v4) qui copie les vidéos d'essai d'Héron d'un conteneur de blobs
vers un autre, avec l'identité managée de la Function. Code de démonstration de la mission
*Architecture Under Fire* (CloudChrono) : il ne contient aucun secret.

## Routes

| Méthode | Route | Effet |
|---|---|---|
| GET | `/api/transferts/sante` | Dit si les quatre réglages sont présents, et ce qui sera copié vers où. |
| POST | `/api/transferts` | Copie les blobs de la source vers la cible et répond 202. Corps facultatif : `{"prefix": "…", "limit": 20}` (100 au plus). |

La Function n'authentifie pas ses appelants : elle est faite pour être publiée derrière une
passerelle d'API qui le fait (jeton Entra, rôle d'application).

## Réglages

| Réglage | Exemple |
|---|---|
| `SOURCE_ACCOUNT` | compte de stockage source |
| `SOURCE_CONTAINER` | `essais` |
| `TARGET_ACCOUNT` | compte de stockage cible |
| `TARGET_CONTAINER` | `videos-dev` |
| `AZURE_CLIENT_ID` | facultatif : identité managée affectée par l'utilisateur ; vide = identité système |

L'identité doit avoir *Storage Blob Data Reader* sur la source et *Storage Blob Data Contributor*
sur la cible.

## Paquet

Chaque release porte `heron-transfert.zip` (code et `node_modules`), prêt pour un déploiement
« zip » ou Flex Consumption.

```sh
npm install --omit=dev
zip -r heron-transfert.zip host.json package.json src node_modules
```

## `mvp/`

Les sondes du MVP d'Héron en DEV (`/api/sonde/prod`, `/api/sonde/dev`, `/api/sonde/transfert`) :
elles disent ce que la Function de DEV atteint et, quand elle n'y arrive pas, si le refus vient
du réseau (délai, DNS, pare-feu du stockage : 504) ou d'un droit manquant (403). `/api/sonde/transfert`
demande un lot à l'API de transfert, avec un jeton de l'identité du MVP, et répond comme elle. La
release porte aussi `heron-mvp.zip`.
