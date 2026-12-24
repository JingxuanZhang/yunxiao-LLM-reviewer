<?php

namespace App\Pay;

class RefundService
{
    public function refund(string $outTradeNo, float $amount): bool
    {
        // 先退款
        $ok = Channel::refund($outTradeNo, $amount);
        // 再回退权益
        if ($ok) {
            Benefit::revoke($outTradeNo);
        }
        return $ok;
    }
}
