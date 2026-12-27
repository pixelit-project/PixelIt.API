const modulePath = require.resolve('../../libs/adminActivity');

require.cache[modulePath] = {
    id: modulePath,
    filename: modulePath,
    loaded: true,
    exports: {
        insertActivity: async () => {},
        requireActivity: async () => {},
        recordActivity: async () => {},
        listActivity: async () => [],
        listFlowAudit: async () => [],
    },
};
