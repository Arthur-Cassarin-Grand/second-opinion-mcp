# Second opinion : faites challenger Claude par d'autres IA

Une extension Claude Desktop, installée en un double-clic (ou un serveur MCP sur **votre** compte Cloudflare), avec une commande `/challenge`. Après une réponse de Claude sur un sujet de jugement (analyse de marché, stratégie, copywriting), `/challenge` envoie la question à d'autres modèles, qui cherchent sur le web avec leurs propres sources et partent d'un contexte vierge. Page de présentation : [arthur-cassarin.com/second-opinion](https://arthur-cassarin.com/second-opinion).

| passe | modèle | dans l'extension |
|---|---|---|
| critique de la réponse de Claude | GPT-6.2 Astra (recherche web OpenAI) | coché par défaut |
| référence | Claude Opus 5.5 sans contexte ni recherche (**recommandé**) | coché par défaut |
| à l'aveugle (sans voir la réponse de Claude) et critique | Grok 4.7 (web + X), Gemini 4 Carbon (Google) | en option |
| critique | Gemini Helium (Google), activé avec Gemini | en option |
| critique | Mistral Large 4 (France), Kimi K3.1 Pro, DeepSeek V4 Pro, Qwen 3.8 (Europe ou États-Unis, jamais en Chine) | en option |

Le livrable est la **liste des désaccords**, jamais un consensus ni un vote. Pour chaque passe, le tableau récapitulatif indique les recherches réellement effectuées : requêtes Google, recherches X avec le nombre de posts lus, et pages consultées, telles que les fournisseurs les déclarent.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/Arthur-Cassarin-Grand/second-opinion-mcp)

## Avant de commencer : coût et données

- **Coût** : environ **1 € par exécution** de `/challenge` avec les réglages par défaut (davantage si vous cochez d'autres modèles), facturé par les fournisseurs sur vos propres clés. Durée : 1 à 3 minutes. Côté Cloudflare, le plan Workers gratuit inclut les Workflows mais limite le calcul à 10 ms de CPU par étape : ce cas n'a pas été testé. En cas d'erreur de dépassement CPU, passez au plan Workers Paid (5 $ par mois).
- **Plafonnez vos dépenses** sur chaque clé (OpenRouter, xAI, Google, OpenAI). Quiconque obtient votre `MCP_TOKEN` peut dépenser vos crédits.
- **Données** : la question et la réponse de Claude partent chez xAI, Google, OpenAI et Anthropic (en direct ou via OpenRouter). Le serveur les garde 1 jour (état des jobs Cloudflare) et ne les écrit jamais dans les logs. N'y mettez des données client que si vous avez le droit de les partager avec ces fournisseurs. Pour une clé Google, utilisez un projet **avec facturation activée** : sur le niveau gratuit, Google peut utiliser les prompts pour améliorer ses produits.

## Installation la plus simple : extension Claude Desktop

Aucun serveur à déployer : le MCP tourne sur votre ordinateur, dans Claude Desktop.

1. Téléchargez [`second-opinion.mcpb`](https://github.com/Arthur-Cassarin-Grand/second-opinion-mcp/releases/latest/download/second-opinion.mcpb).
2. Double-cliquez dessus : Claude Desktop propose de l'installer.
3. Collez votre clé [OpenRouter](https://openrouter.ai/keys) (la seule obligatoire), cochez les modèles voulus, puis **cliquez sur « Enregistrer » en bas des réglages** (facile à manquer) et activez l'extension. Les clés xAI, Google et OpenAI sont facultatives (voir le tableau ci-dessous).
4. Dans une conversation, après une réponse de Claude : menu **+**, puis **challenge**.

Dans les réglages de l'extension, une case par modèle :

| modèle | par défaut | passes | hébergement |
|---|---|---|---|
| GPT | coché | critique | OpenAI (direct ou via OpenRouter) |
| Référence Claude vierge (**recommandé**) | coché | à l'aveugle, sans recherche | Anthropic via OpenRouter |
| Grok | décoché | aveugle + critique | xAI |
| Gemini | décoché | Carbon : aveugle + critique ; Helium : critique | Google |
| Mistral Large 4 | décoché | critique | Mistral (France) |
| Kimi K3.1 Pro, DeepSeek V4 Pro, Qwen 3.8 | décochés | critique | Nebius (Pays-Bas) ou États-Unis, jamais en Chine |

Une case décochée l'emporte toujours sur ce que Claude demande. Sur Cloudflare, les mêmes réglages passent par les variables `ENABLE_GPT`, `ENABLE_CLAUDE_BASELINE`, `ENABLE_GROK`, `ENABLE_GEMINI`, `ENABLE_HELIUM` (actives si absentes ; `ENABLE_GEMINI=false` coupe aussi Helium) et `ENABLE_KIMI`, `ENABLE_DEEPSEEK`, `ENABLE_QWEN`, `ENABLE_MISTRAL` (inactives si absentes).

Les clés sont gardées masquées par Claude Desktop. Les résultats des jobs sont gardés 1 jour dans un fichier temporaire privé de votre ordinateur, pour ne pas payer deux fois si l'extension redémarre.

Pour construire l'extension vous-même : `npm install && npm run pack:desktop`.

## Installation sur Cloudflare (claude.ai, Claude Code, plusieurs appareils)

### 1. Les clés

| clé | obligatoire | à quoi elle sert |
|---|---|---|
| `MCP_TOKEN` | oui | protège votre serveur. Générez-la avec `openssl rand -hex 32` et gardez-la |
| `OPENROUTER_API_KEY` | oui | [OpenRouter](https://openrouter.ai/keys) : suffit à faire tourner les 7 passes |
| `XAI_API_KEY` | non, recommandée avec Grok | Grok lance plus souvent de vraies recherches sur X et le web, et vous voyez lesquelles |
| `GEMINI_API_KEY` | non, recommandée avec Gemini | Gemini cherche sur Google, avec ses requêtes et ses sources visibles |
| `OPENAI_API_KEY` | non | GPT en direct : liste des requêtes et des pages consultées |

Avec OpenRouter seul, tout fonctionne, mais les recherches X et Google ne sont pas prouvées, et Gemini ne renvoie pas ses sources. Pour une clé optionnelle que vous n'avez pas, tapez `none`.

### 2. Déployer le serveur

Cliquez sur le bouton **Deploy to Cloudflare** ci-dessus. Cloudflare copie ce dépôt dans votre GitHub, vous demande les clés, puis déploie le Worker. Vérifiez ensuite :

```sh
curl https://second-opinion-mcp.<votre-sous-domaine>.workers.dev/health
# ok second-opinion 2.9.2 (... grok via xai, gemini via google, openai via openai ...)
```

`/health` indique par quelle route passe chaque modèle.

<details><summary>Déploiement manuel (sans le bouton)</summary>

```sh
git clone https://github.com/Arthur-Cassarin-Grand/second-opinion-mcp && cd second-opinion-mcp
npm install
npx wrangler secret put MCP_TOKEN
npx wrangler secret put OPENROUTER_API_KEY
npx wrangler secret put XAI_API_KEY        # optionnel
npx wrangler secret put GEMINI_API_KEY     # optionnel
npx wrangler secret put OPENAI_API_KEY     # optionnel
npm test && npx wrangler deploy
```
</details>

### 3. Brancher Claude

**Claude Code** (recommandé : la commande `/challenge` est incluse) :

```
/plugin marketplace add Arthur-Cassarin-Grand/second-opinion-mcp
/plugin install second-opinion@second-opinion
```

Le plugin vous demande l'URL du Worker (sans `/mcp`) et votre `MCP_TOKEN`, stocké de façon masquée. Redémarrez Claude Code.

**Claude Desktop ou claude.ai** : Paramètres, Connecteurs, ajouter un connecteur personnalisé avec l'URL `https://second-opinion-mcp.<votre-sous-domaine>.workers.dev/mcp/<MCP_TOKEN>`. La commande `/challenge` n'y existe pas : demandez à Claude d'appeler l'outil `challenge` avec la question (brief neutre) et sa réponse (draft).

## Utilisation

Après une réponse de Claude que vous voulez éprouver :

```
/second-opinion:challenge
/second-opinion:challenge hypothèses de prix
```

Claude rédige un brief neutre (sans trace de sa réponse), lance les 7 passes, puis affiche dans l'ordre : les réponses brutes, le tableau des désaccords, la vérification des faits nouveaux, ce qu'il change ou maintient, et les objections que ni sa réponse ni la référence Claude n'avaient vues.

Options de l'outil `challenge` : `role` (perspective d'expert), `openai` (`off`, `critique` par défaut, ou `both`), `model_overrides` (version de Grok pour cet appel seulement, par exemple `{"grok": "grok-4.3"}` ; sans ce paramètre, Grok 4.7). `second_opinion` accepte le même `model_overrides`.

## Faire écouter un fichier audio à Gemini (Worker Cloudflare seulement)

L'outil `listen_audio` fait écouter à Gemini une musique, une voix ou un bruitage et rend un avis écrit avec des minutages (`MM:SS`). Il existe sur le Worker, pas dans l'extension Claude Desktop, et demande la clé `GEMINI_API_KEY` : pour l'audio, il n'y a pas de secours par OpenRouter.

| Paramètre | Rôle |
|---|---|
| `question` | Ce qu'il faut juger, en texte libre. |
| `audio` | 1 à 5 fichiers, comparés entre eux. Pour chacun : `url` (lien https que le Worker télécharge lui-même, par exemple un lien signé ElevenLabs) `ref` (fichier déposé, voir ci-dessous) ou `music_ref` (morceau créé par `create_music`), et un `label` facultatif. |
| `models` | 1 à 3 modèles Gemini, une passe chacun, pour les comparer. Par défaut `["gemini-4-neon"]`. Exemple : `["gemini-4-neon", "gemini-helium", "gemini-4-carbon"]`. |

Comme les autres outils, l'appel attend 45 s au plus puis rend un `job_id` à relever avec `get_second_opinion`. Le résultat donne, pour chaque modèle, la réponse, la durée écoutée et le coût estimé.

**Fichier présent sur votre ordinateur ou dans le bac à sable de Claude.** Un MP3 ne peut pas passer par la conversation. `prepare_audio_upload` rend une commande `curl -T` vers un lien signé, valable 15 minutes ; chaque envoi répond par un `audio_ref` à passer à `listen_audio`, réutilisable 46 heures. La machine qui lance `curl` doit pouvoir joindre l'adresse du Worker (`second-opinion-mcp.<votre-sous-domaine>.workers.dev`) : dans claude.ai, ajoutez ce domaine aux domaines autorisés de l'accès réseau.

**Formats et tailles.** MP3, WAV, FLAC, OGG, AAC, M4A, AIFF, reconnus à leurs premiers octets et non à leur extension. 100 Mo par fichier ; 32 Mo si le serveur du lien n'annonce pas la taille. Les liens d'envoi et les `audio_ref` sont signés avec `MCP_TOKEN` : gardez pour ce secret une valeur aléatoire (`openssl rand -hex 32`), pas une phrase.

**Où va le son.** Le Worker ne garde rien : il transmet le fichier à Google (Files API de Gemini), qui le supprime au bout de 48 heures. Un fichier venu d'un lien est supprimé de chez Google à la fin de l'écoute (au pire, si la tâche est interrompue, à l'échéance des 48 heures). Le lien fourni reste un jour dans l'état de la tâche Cloudflare, comme les briefs.

**Liens refusés.** Seuls passent les liens `https` sur le port standard vers un nom d'hôte public : pas d'adresse IP, pas de `localhost` ni de nom interne, pas d'identifiants dans l'adresse, pas de nom qui se résout vers une adresse privée. Chaque redirection (3 au plus) repasse les mêmes contrôles.

**Ce que Gemini entend.** Une version mono à débit réduit (16 kbit/s, d'après la documentation de Google) : l'outil convient pour juger un jeu de voix, une ambiance, un rythme, la place d'un bruitage ou l'équilibre voix et musique, pas pour juger la stéréo ou la finesse d'un mixage.

## Créer une musique avec Lyria 4 (Worker Cloudflare seulement, payant)

L'outil `create_music` fait composer un morceau par Lyria 4, le modèle de création musicale de Google. **Chaque appel coûte 0,10 $, quelle que soit la durée, et chaque retouche aussi** ; une demande refusée par Google n'est pas facturée. Le serveur ne relance jamais une demande de lui-même ; seul un redémarrage de la plateforme Cloudflare pendant la création, rare, peut l'envoyer deux fois. Il passe par la même clé `GEMINI_API_KEY` (palier payant).

| Paramètre | Rôle |
|---|---|
| `prompt` | Ce qu'il faut composer : durée, tempo, tonalité, instruments, ambiance, structure. Pour une retouche : quoi changer et où (« entre 0:40 et 0:55, remplace le synthé par un violoncelle »). |
| `instrumental` | `true` par défaut : sans voix. `false` pour un morceau chanté. |
| `reference` | Facultatif : une piste purement instrumentale, WAV ou MP3, 3 secondes au moins, par `url` ou par `ref` (les deux mêmes chemins que `listen_audio`). Google refuse toute voix. |
| `edit_of` | Facultatif : le `music_ref` d'un morceau créé ici, pour le retoucher. Une seule piste d'instrument ajoutée, retirée ou remplacée par appel. |

Le résultat se relève avec `get_second_opinion` (jusqu'à 5 minutes) : un lien de téléchargement valable 7 jours, un `music_ref` pour les retouches, le plan du morceau rendu par Lyria et le coût. Le fichier est un MP3 stéréo 48 kHz à 192 kbit/s, de 45 secondes à 5 minutes environ, marqué par Google (SynthID, C2PA).

**Où est le morceau.** Pas sur Cloudflare : Google garde la création 55 jours, ce qui permet les retouches, et le lien de téléchargement la relit chez Google à chaque fois. Une référence audio reste 48 heures chez Google ; passé ce délai, les retouches d'un morceau fait à partir d'elle échouent.

**Pas de WAV en sortie pour l'instant** : cinq minutes en WAV pèsent près de 60 Mo, trop pour la mémoire du Worker telle que la réponse de Google est lue.

## Réglages

Variables dans `wrangler.jsonc` (ou dans le tableau de bord Cloudflare) :

| variable | défaut | rôle |
|---|---|---|
| `CHALLENGE_OPENAI` | `critique` | passes GPT par défaut : `off`, `critique`, `both` |
| `GEMINI_DIRECT_MODEL` | `gemini-4-carbon` | modèle Gemini principal en direct |
| `GEMINI_SLUG` | `google/gemini-4-carbon` | modèle Gemini principal via OpenRouter (repli sur `google/gemini-4-argon` si refusé) |
| `MODEL_TIMEOUT_MS` | `240000` | délai maximal par modèle |

Les autres identifiants de modèles sont dans `src/models.ts`. Ils changent vite : vérifiez-les si un modèle renvoie une erreur.

## Limites connues

- Les modèles décident eux-mêmes de chercher. Une passe sans recherche est signalée par un ⚠️.
- Si une clé directe échoue (clé invalide, quota), la passe repart sur OpenRouter avec un avertissement : ses sources ne sont alors pas prouvées.
- Les coûts Gemini et GPT sont estimés d'après les prix publics (signe `~`). Le coût de Grok est celui que renvoie xAI.
- Claude Code et Claude Desktop coupent un appel d'outil MCP après 60 s environ. Les modèles tournent donc en tâche de fond, et Claude récupère le résultat avec `get_second_opinion`.
- Un seul jeton partagé, sans limite de débit : ne le diffusez pas.

## Licence

MIT. Auteur : Arthur Cassarin ([LinkedIn](https://www.linkedin.com/in/arthur-cassarin-grand/)).
