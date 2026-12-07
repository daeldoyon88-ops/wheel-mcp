# Wheel MCP Remote — méthode de travail

## Ancienne gouvernance
`governance/` et `checkpoints/` (gates, autorités GEE, manifestes, reçus, sceaux, ledgers,
préflight) sont des archives historiques non contraignantes. Ne pas les appliquer ;
ne pas les modifier ni les supprimer sans demande. Aucun préflight n'est requis.

## Règles
1. Une demande explicite d'implémentation du propriétaire autorise les modifications et
   les tests locaux nécessaires dans son périmètre.
2. Inspecter le code et ses dépendances avant toute modification.
3. Préserver les fonctionnalités existantes et les protections financières (Expected Move,
   POP, SAFE/BALANCED/AGGRESSIVE, vetos, rendements, Top Wheel, Combos, Journal POP).
4. Vérifier la cohérence frontend, backend, API, fournisseurs et consommateurs concernés.
5. Tester en proportion du risque, hors ligne si possible ; aucun test n'écrit dans `data/`.
6. Préserver les données et les modifications locales existantes.
7. Aucune opération Git destructive (clean, reset, restore, checkout de fichiers, stash,
   add -A, add .). Commit seulement sur demande, avec des chemins explicites.
8. Aucun push sans autorisation.
9. Aucune dépense ni accès externe (réseau, Yahoo, IBKR) non autorisé.
10. Rapporter honnêtement les modifications, les résultats des tests et les limites.
11. Garder une possibilité de retour arrière.
12. Ne pas élargir la modification demandée.

Une revue indépendante peut être demandée pour les modifications financières critiques.
