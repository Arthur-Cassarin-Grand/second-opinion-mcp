# Second opinion : faites challenger Claude par d'autres IA

Une extension Claude Desktop, installée en un double-clic (ou un serveur MCP sur **votre** compte Cloudflare), avec une commande `/challenge`. Après une réponse de Claude sur un sujet de jugement (analyse de marché, stratégie, copywriting), `/challenge` envoie la question à d'autres modèles, qui cherchent sur le web avec leurs propres sources et partent d'un contexte vierge. Page de présentation : [arthur-cassarin.com/second-opinion](https://arthur-cassarin.com/second-opinion).

| passe | modèle | dans l'extension |
|---|---|---|
| critique de la réponse de Claude | GPT-6.2 Astra (recherche web OpenAI) | coché par défaut |
| référence | Claude Opus 5.5 sans contexte ni recherche (**recommandé**) | coché par défaut |
| à l'aveugle (sans voir la réponse de Claude) et critique | Grok 4.7 (web + X), Gemini 4 (Google) | en option |
| critique | Mistral Large 4 (France), Kimi K3.1 Pro, DeepSeek V4 Pro, Qwen 3.8 (Europe ou États-Unis, jamais en Chine) | en option |

Le livrable est la **liste des désaccords**, jamais un consensus ni un vote. Pour chaque passe, le tableau récapitulatif indique les recherches réellement effectuées : requêtes Google, recherches X avec le nombre de posts lus, et pages consultées, telles que les fournisseurs les déclarent.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/Arthur-Cassarin-Grand/second-opinion-mcp)

## Avant de commencer : coût et données

- **Coût** : de 0,60 $ environ (réglages par défaut : GPT et la référence Claude) à 2 $ environ (tous les modèles cochés) par `/challenge`, facturé par les fournisseurs sur vos propres clés. Durée : 1 à 3 minutes. Côté Cloudflare, le plan Workers gratuit inclut les Workflows mais limite le calcul à 10 ms de CPU par étape : ce cas n'a pas été testé. En cas d'erreur de dépassement CPU, passez au plan Workers Paid (5 $ par mois).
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
| Gemini | décoché | aveugle + critique | Google |
| Mistral Large 4 | décoché | critique | Mistral (France) |
| Kimi K3.1 Pro, DeepSeek V4 Pro, Qwen 3.8 | décochés | critique | Nebius (Pays-Bas) ou États-Unis, jamais en Chine |

Une case décochée l'emporte toujours sur ce que Claude demande. Sur Cloudflare, les mêmes réglages passent par les variables `ENABLE_GPT`, `ENABLE_CLAUDE_BASELINE`, `ENABLE_GROK`, `ENABLE_GEMINI` (actives si absentes) et `ENABLE_KIMI`, `ENABLE_DEEPSEEK`, `ENABLE_QWEN`, `ENABLE_MISTRAL` (inactives si absentes).

Les clés sont gardées masquées par Claude Desktop. Les résultats des jobs sont gardés 1 jour dans un fichier temporaire privé de votre ordinateur, pour ne pas payer deux fois si l'extension redémarre.

Pour construire l'extension vous-même : `npm install && npm run pack:desktop`.

## Installation sur Cloudflare (claude.ai, Claude Code, plusieurs appareils)

### 1. Les clés

| clé | obligatoire | à quoi elle sert |
|---|---|---|
| `MCP_TOKEN` | oui | protège votre serveur. Générez-la avec `openssl rand -hex 32` et gardez-la |
| `OPENROUTER_API_KEY` | oui | [OpenRouter](https://openrouter.ai/keys) : suffit à faire tourner les 6 passes |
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

Claude rédige un brief neutre (sans trace de sa réponse), lance les 6 passes, puis affiche dans l'ordre : les réponses brutes, le tableau des désaccords, la vérification des faits nouveaux, ce qu'il change ou maintient, et les objections que ni sa réponse ni la référence Claude n'avaient vues.

Options de l'outil `challenge` : `role` (perspective d'expert), `openai` (`off`, `critique` par défaut, ou `both`).

## Réglages

Variables dans `wrangler.jsonc` (ou dans le tableau de bord Cloudflare) :

| variable | défaut | rôle |
|---|---|---|
| `CHALLENGE_OPENAI` | `critique` | passes GPT par défaut : `off`, `critique`, `both` |
| `GEMINI_DIRECT_MODEL` | `gemini-4-carbon` | modèle Gemini en direct |
| `GEMINI_SLUG` | `google/gemini-4-argon` | modèle Gemini via OpenRouter |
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
