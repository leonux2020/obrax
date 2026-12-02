/** The name an expense goes by in lists / aria labels: the shop first, then what was bought, then a plain "Gasto". */
export const expenseTitle = (e, t) => e.supplier || e.description || t('exp.fallback');
