import { ProvisioningStatus } from '@prisma/client';
import { STUCK_RUNNING_TTL_MS } from './provisioning.constants';
import { ProvisioningRunnerService } from './provisioning-runner.service';

describe('ProvisioningRunnerService reclaimStuckRunning', () => {
  it('exports a positive stuck RUNNING TTL (30 minutes)', () => {
    expect(STUCK_RUNNING_TTL_MS).toBe(30 * 60 * 1000);
  });

  it('flips stuck RUNNING rows to FAILED with E_RUNNING_STUCK', async () => {
    const updateMany = jest.fn().mockResolvedValue({ count: 1 });
    const prisma = {
      whitelabelProvisioning: { updateMany },
    };
    const runner = new ProvisioningRunnerService(
      prisma as never,
      {} as never,
      {} as never,
    );

    await (
      runner as unknown as {
        reclaimStuckRunning: (id: string) => Promise<void>;
      }
    ).reclaimStuckRunning('prov-stuck');

    expect(updateMany).toHaveBeenCalledTimes(1);
    const arg = updateMany.mock.calls[0][0];
    expect(arg.where.id).toBe('prov-stuck');
    expect(arg.where.status).toBe(ProvisioningStatus.RUNNING);
    expect(arg.where.updatedAt.lt).toBeInstanceOf(Date);
    expect(arg.data.status).toBe(ProvisioningStatus.FAILED);
    expect(arg.data.errorCode).toBe('E_RUNNING_STUCK');
  });
});
